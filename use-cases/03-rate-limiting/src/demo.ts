import { pathToFileURL } from 'node:url';
import { assertEqual, assertTrue, runVerification } from '../../../shared/assert.js';
import { USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger, sleep } from '../../../shared/logger.js';
import {
  cleanupPrefix,
  closeAllClients,
  createRedisClient,
  ensureRedisReady,
} from '../../../shared/redis-client.js';
import { FixedWindowRateLimiter } from './fixed-window.js';
import { SlidingWindowLogRateLimiter } from './sliding-window-log.js';
import { TokenBucketRateLimiter } from './token-bucket.js';

export async function runRateLimitingDemo(): Promise<void> {
  const redis = createRedisClient('03-ratelimit');
  await ensureRedisReady(redis);
  await cleanupPrefix(redis, USE_CASE_PREFIXES.rateLimit);

  logger.section('Use Case 03: API Rate Limiting (Fixed Window, Sliding Log, Lua Token Bucket)');

  // 1. Fixed Window Counter
  const fixed = new FixedWindowRateLimiter(redis, 5, 1500);
  const fixedBurst = await Promise.all(
    Array.from({ length: 8 }, () => fixed.consume('api-key-fixed')),
  );
  const fixedAllowed = fixedBurst.filter((r) => r.allowed).length;
  const fixedBlocked = fixedBurst.filter((r) => !r.allowed);
  logger.info('03-ratelimit', `Fixed Window (limit=5/1.5s, burst=8): allowed=${fixedAllowed}, throttled=${fixedBlocked.length}`, fixedBlocked[0]?.headers);
  assertEqual(fixedAllowed, 5, 'fixed window allows exactly 5 requests');
  assertEqual(fixedBlocked.length, 3, 'fixed window throttles 3 excess requests');
  assertTrue((fixedBlocked[0]?.retryAfterMs ?? 0) > 0, 'throttled response includes retryAfterMs');
  assertTrue(fixedBlocked[0]?.headers['Retry-After'] !== undefined, 'throttled response includes Retry-After header');

  // 2. Sliding Window Log
  const sliding = new SlidingWindowLogRateLimiter(redis, 4, 1000);
  const slidingBurst = await Promise.all(
    Array.from({ length: 7 }, () => sliding.consume('user-sliding')),
  );
  const slidingAllowed = slidingBurst.filter((r) => r.allowed).length;
  const slidingBlocked = slidingBurst.filter((r) => !r.allowed);
  logger.info('03-ratelimit', `Sliding Window Log (limit=4/1.0s, burst=7): allowed=${slidingAllowed}, throttled=${slidingBlocked.length}`, slidingBlocked[0]?.headers);
  assertEqual(slidingAllowed, 4, 'sliding window log allows exactly 4 requests');
  assertEqual(slidingBlocked.length, 3, 'sliding window log throttles 3 excess requests');

  await sleep(1050);
  const afterSlidingReset = await sliding.consume('user-sliding');
  assertTrue(afterSlidingReset.allowed, 'sliding window allows request after 1s window slides past');

  // 3. Token Bucket (Lua + Redis TIME)
  const bucket = new TokenBucketRateLimiter(redis, 5, 4); // capacity 5, 4 tokens/sec (250ms per token)
  const bucketBurst = await Promise.all(
    Array.from({ length: 8 }, () => bucket.consume('ip-token-bucket')),
  );
  const bucketAllowed = bucketBurst.filter((r) => r.allowed).length;
  const bucketBlocked = bucketBurst.filter((r) => !r.allowed);
  logger.info('03-ratelimit', `Token Bucket (cap=5, 4/s, burst=8): allowed=${bucketAllowed}, throttled=${bucketBlocked.length}`, bucketBlocked[0]?.headers);
  assertEqual(bucketAllowed, 5, 'token bucket allows initial burst capacity of 5');
  assertEqual(bucketBlocked.length, 3, 'token bucket throttles 3 excess requests');
  assertTrue((bucketBlocked[0]?.retryAfterMs ?? 0) > 0, 'token bucket computes retryAfterMs until next token');

  // Wait ~600ms -> ~2.4 tokens refilled -> 2 allowed, 3rd throttled
  await sleep(600);
  const refill1 = await bucket.consume('ip-token-bucket');
  const refill2 = await bucket.consume('ip-token-bucket');
  const refill3 = await bucket.consume('ip-token-bucket');
  logger.info('03-ratelimit', `After 600ms refill: r1=${refill1.allowed}, r2=${refill2.allowed}, r3=${refill3.allowed}`);
  assertTrue(refill1.allowed && refill2.allowed, 'refilled tokens allow 2 subsequent requests');
  assertEqual(refill3.allowed, false, '3rd request exceeds refilled tokens and is throttled');

  await cleanupPrefix(redis, USE_CASE_PREFIXES.rateLimit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerification('03-rate-limiting', runRateLimitingDemo)
    .catch((err) => {
      logger.error('03-rate-limiting', 'Demo failed', err);
      process.exitCode = 1;
    })
    .finally(() => closeAllClients());
}
