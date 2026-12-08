import { pathToFileURL } from 'node:url';
import { assertBetween, assertEqual, assertTrue, runVerification } from '../../../shared/assert.js';
import { USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger } from '../../../shared/logger.js';
import {
  cleanupPrefix,
  closeAllClients,
  createRedisClient,
  ensureRedisReady,
} from '../../../shared/redis-client.js';
import { DauBitmapAnalytics } from './dau-bitmap.js';
import { GeoSearchService } from './geo-service.js';
import { UniqueVisitorHll } from './unique-visitors-hll.js';

export async function runGeoAndAnalyticsDemo(): Promise<void> {
  const redis = createRedisClient('07-analytics');
  await ensureRedisReady(redis);
  await cleanupPrefix(redis, USE_CASE_PREFIXES.analytics);

  logger.section('Use Case 07: Geospatial Search, DAU Bitmaps & HyperLogLog Analytics');

  // (a) Geospatial radius search around Union Square, San Francisco (-122.4075, 37.7879)
  const geo = new GeoSearchService(redis, 'drivers');
  await geo.addLocations([
    { id: 'drv-1', longitude: -122.4110, latitude: 37.7895 }, // ~0.35 km
    { id: 'drv-2', longitude: -122.4230, latitude: 37.7790 }, // ~1.68 km
    { id: 'drv-3', longitude: -122.4450, latitude: 37.7800 }, // ~3.41 km
    { id: 'drv-4', longitude: -122.2711, latitude: 37.8044 }, // Oakland ~12.1 km
  ]);

  const nearby = await geo.findNearby(-122.4075, 37.7879, 5);
  logger.info('07-geo', 'Nearby drivers within 5km:', nearby.map((d) => `${d.id}=${d.distanceKm}km`));
  assertEqual(nearby.length, 3, '3 drivers within 5km radius (Oakland excluded)');
  assertEqual(nearby.map((d) => d.id).join(','), 'drv-1,drv-2,drv-3', 'drivers sorted ascending by distance');
  assertTrue((nearby[0]?.distanceKm ?? 99) < 1, 'nearest driver < 1km');

  const sfToOakland = await geo.distanceKm('drv-1', 'drv-4');
  assertTrue(sfToOakland !== null && sfToOakland > 10, 'GEODIST drv-1 <-> drv-4 exceeds 10km');

  // (b) Bitmaps for DAU, Union & Multi-Day Retention
  const dau = new DauBitmapAnalytics(redis);
  await dau.markActive('2026-12-06', [1, 2, 3, 4, 5]);
  await dau.markActive('2026-12-07', [2, 3, 5, 6]);
  await dau.markActive('2026-12-08', [2, 5, 7, 8]);

  const dauDay1 = await dau.getDauCount('2026-12-06');
  const retained3Days = await dau.countRetainedUsers(['2026-12-06', '2026-12-07', '2026-12-08'], 'retained-3d');
  const union3Days = await dau.countUnionActiveUsers(['2026-12-06', '2026-12-07', '2026-12-08'], 'union-3d');
  logger.info('07-bitmap', `DAU day1=${dauDay1}, 3-day retained (AND)=${retained3Days}, 3-day total active (OR)=${union3Days}`);

  assertEqual(dauDay1, 5, 'day 1 DAU equals 5');
  assertEqual(await dau.isActive('2026-12-07', 4), false, 'user 4 inactive on day 2');
  assertEqual(retained3Days, 2, 'users 2 & 5 active on all 3 days');
  assertEqual(union3Days, 8, 'users 1..8 active across union of 3 days');

  // (c) HyperLogLog unique visitor estimation & memory comparison
  const hll = new UniqueVisitorHll(redis);
  const webVisitors = Array.from({ length: 1500 }, (_, i) => `vis-${i}`);
  const mobileVisitors = Array.from({ length: 1500 }, (_, i) => `vis-${i + 1000}`); // 500 overlap -> 2500 true unique

  await hll.recordVisitors('web', webVisitors);
  await hll.recordVisitors('mobile', mobileVisitors);

  const webEst = await hll.estimateUnique('web');
  const mobileEst = await hll.estimateUnique('mobile');
  const mergedEst = await hll.mergeChannels('all-channels', ['web', 'mobile']);
  logger.info('07-hll', `Estimates: web=${webEst} (true 1500), mobile=${mobileEst} (true 1500), merged=${mergedEst} (true 2500)`);
  assertBetween(mergedEst, 2400, 2600, 'PFMERGE estimate within +/-4% of true 2500 unique visitors');

  const benchIds = Array.from({ length: 5000 }, (_, i) => `visitor-uuid-${i}`);
  const bench = await hll.compareMemoryVsSet(benchIds);
  logger.info('07-hll', 'HLL vs Exact SET (5,000 visitors):', bench);
  assertEqual(bench.exactCount, 5000, 'exact SET holds 5000 unique items');
  assertTrue(bench.hllBytes <= 16384, 'HLL stays within ~12-16 KB bound');
  assertTrue(bench.memorySavedPercent > 85, 'HLL saves >85% RAM compared to exact SET');

  await cleanupPrefix(redis, USE_CASE_PREFIXES.analytics);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerification('07-geospatial-and-analytics', runGeoAndAnalyticsDemo)
    .catch((err) => {
      logger.error('07-geospatial-and-analytics', 'Demo failed', err);
      process.exitCode = 1;
    })
    .finally(() => closeAllClients());
}
