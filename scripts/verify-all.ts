import { runVerification } from '../shared/assert.js';
import { logger } from '../shared/logger.js';
import { closeAllClients } from '../shared/redis-client.js';
import { runCachingDemo } from '../use-cases/01-caching/src/demo.js';
import { runSessionManagementDemo } from '../use-cases/02-session-management/src/demo.js';
import { runRateLimitingDemo } from '../use-cases/03-rate-limiting/src/demo.js';
import { runLeaderboardDemo } from '../use-cases/04-realtime-leaderboards/src/demo.js';
import { runMessagingDemo } from '../use-cases/05-messaging-queues-streams/src/demo.js';
import { runDistributedLockingDemo } from '../use-cases/06-distributed-locking/src/demo.js';
import { runGeoAndAnalyticsDemo } from '../use-cases/07-geospatial-and-analytics/src/demo.js';

interface SuiteEntry {
  name: string;
  run: () => Promise<void>;
}

const SUITES: SuiteEntry[] = [
  { name: '01-caching', run: runCachingDemo },
  { name: '02-session-management', run: runSessionManagementDemo },
  { name: '03-rate-limiting', run: runRateLimitingDemo },
  { name: '04-realtime-leaderboards', run: runLeaderboardDemo },
  { name: '05-messaging-queues-streams', run: runMessagingDemo },
  { name: '06-distributed-locking', run: runDistributedLockingDemo },
  { name: '07-geospatial-and-analytics', run: runGeoAndAnalyticsDemo },
];

async function main(): Promise<void> {
  const overallStart = performance.now();
  const summary: Array<{ name: string; status: 'PASS' | 'FAIL'; ms: number }> = [];

  for (const suite of SUITES) {
    const t0 = performance.now();
    try {
      await runVerification(suite.name, suite.run);
      summary.push({ name: suite.name, status: 'PASS', ms: Math.round(performance.now() - t0) });
    } catch {
      summary.push({ name: suite.name, status: 'FAIL', ms: Math.round(performance.now() - t0) });
      process.exitCode = 1;
      break;
    }
  }

  logger.section('Verification Summary');
  for (const row of summary) {
    logger.info('verify-all', `${row.status}  ${row.name.padEnd(30)} (${row.ms}ms)`);
  }

  const totalMs = Math.round(performance.now() - overallStart);
  if (summary.length === SUITES.length && summary.every((s) => s.status === 'PASS')) {
    logger.success('verify-all', `All ${SUITES.length} Redis use cases verified in ${totalMs}ms`);
  }
}

main()
  .catch((err) => {
    logger.error('verify-all', 'Fatal error in verification runner', err);
    process.exitCode = 1;
  })
  .finally(() => closeAllClients());
