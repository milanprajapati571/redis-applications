import { pathToFileURL } from 'node:url';
import { assertEqual, assertTrue, runVerification } from '../../../shared/assert.js';
import { USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger, measureMs, sleep } from '../../../shared/logger.js';
import {
  cleanupPrefix,
  closeAllClients,
  createRedisClient,
  ensureRedisReady,
} from '../../../shared/redis-client.js';
import { ProductCacheService, SimulatedProductDb } from './cache-service.js';

export async function runCachingDemo(): Promise<void> {
  const redis = createRedisClient('01-caching');
  await ensureRedisReady(redis);
  await cleanupPrefix(redis, USE_CASE_PREFIXES.caching);

  logger.section('Use Case 01: Application & Database Caching (Cache-Aside + Stampede Defense)');

  const db = new SimulatedProductDb(150);
  const service = new ProductCacheService(redis, db, 'node-1', {
    baseTtlSeconds: 2,
    jitterSeconds: 1,
    negativeTtlSeconds: 3,
  });

  // 1. Cold miss vs. warm hit latency
  const cold = await measureMs(() => service.getProduct('p-101'));
  logger.info('01-caching', `Cold read p-101: ${cold.elapsedMs}ms (${cold.result.source})`);
  assertEqual(cold.result.source, 'db_miss_populated', 'first read must miss cache');
  assertEqual(cold.result.value?.priceCents, 14900, 'initial price matches DB');
  assertEqual(db.readCount, 1, 'DB read once on cold miss');

  const warm = await measureMs(() => service.getProduct('p-101'));
  logger.info('01-caching', `Warm read p-101: ${warm.elapsedMs}ms (${warm.result.source})`);
  assertEqual(warm.result.source, 'cache_hit', 'second read must hit cache');
  assertEqual(db.readCount, 1, 'DB read count unchanged on cache hit');
  assertTrue(warm.elapsedMs < cold.elapsedMs / 3, `warm hit (${warm.elapsedMs}ms) much faster than cold miss (${cold.elapsedMs}ms)`);

  // 2. Cache stampede defense across 8 simulated independent app instances (local single-flight disabled)
  const readsBeforeStampede = db.readCount;
  const workers = Array.from({ length: 8 }, (_, idx) =>
    new ProductCacheService(redis, db, `pod-${idx + 1}`, {
      baseTtlSeconds: 10,
      jitterSeconds: 2,
      disableLocalSingleFlight: true,
    }),
  );

  const stampedeResults = await Promise.all(workers.map((w) => w.getProduct('p-102')));
  const dbReadsDuringStampede = db.readCount - readsBeforeStampede;
  const populatedCount = stampedeResults.filter((r) => r.source === 'db_miss_populated').length;
  const hitCount = stampedeResults.filter((r) => r.source === 'cache_hit').length;

  logger.info(
    '01-caching',
    `Stampede test (8 concurrent pods on cold p-102): DB reads=${dbReadsDuringStampede}, populated=${populatedCount}, cache_hits=${hitCount}`,
  );
  assertEqual(dbReadsDuringStampede, 1, 'distributed Redis mutex must limit cold burst to exactly 1 DB query');
  assertEqual(populatedCount, 1, 'only lock winner populates from DB');
  assertEqual(hitCount, 7, 'remaining 7 pods serve from populated cache');

  // 3. Write invalidation
  await service.updateProductPrice('p-101', 12900);
  const afterUpdate = await service.getProduct('p-101');
  assertEqual(afterUpdate.source, 'db_miss_populated', 'write must invalidate stale cache entry');
  assertEqual(afterUpdate.value?.priceCents, 12900, 'post-invalidation read reflects updated DB price');

  // 4. Negative caching (penetration protection)
  const missing1 = await service.getProduct('p-nonexistent');
  const missing2 = await service.getProduct('p-nonexistent');
  assertEqual(missing1.source, 'db_miss_not_found', 'first missing ID hits DB');
  assertEqual(missing2.source, 'negative_cache_hit', 'second missing ID hits negative cache sentinel');

  // 5. TTL expiration verification
  const ttl = await service.getRemainingTtlSeconds('p-101');
  logger.info('01-caching', `Waiting ${(ttl + 0.3).toFixed(1)}s for jittered TTL expiration on p-101...`);
  assertBetween(ttl, 1, 3, 'jittered TTL for p-101 is within [base, base+jitter]');
  await sleep((ttl + 0.4) * 1000);

  const afterExpiry = await service.getProduct('p-101');
  assertEqual(afterExpiry.source, 'db_miss_populated', 'expired key must re-fetch from DB');

  await cleanupPrefix(redis, USE_CASE_PREFIXES.caching);
}

// Import helper here to avoid unused import if needed
function assertBetween(actual: number, min: number, max: number, msg: string): void {
  assertTrue(actual >= min && actual <= max, `${msg} (got ${actual}, expected [${min}, ${max}])`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerification('01-caching', runCachingDemo)
    .catch((err) => {
      logger.error('01-caching', 'Demo failed', err);
      process.exitCode = 1;
    })
    .finally(() => closeAllClients());
}
