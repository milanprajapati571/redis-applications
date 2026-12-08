import { pathToFileURL } from 'node:url';
import { assertEqual, assertTrue, runVerification } from '../../../shared/assert.js';
import { USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger } from '../../../shared/logger.js';
import {
  cleanupPrefix,
  closeAllClients,
  createRedisClient,
  ensureRedisReady,
} from '../../../shared/redis-client.js';
import { RealtimeLeaderboard } from './leaderboard.js';

export async function runLeaderboardDemo(): Promise<void> {
  const redis = createRedisClient('04-leaderboard');
  await ensureRedisReady(redis);
  await cleanupPrefix(redis, USE_CASE_PREFIXES.leaderboard);

  logger.section('Use Case 04: Real-Time Leaderboards (ZSET, Deterministic Tie-Break, Nearby Window)');

  const baseTime = Date.now();
  const board = new RealtimeLeaderboard(redis, 'season-1', baseTime - 60_000);

  // Seed players; bob and carol deliberately tie at 1500, bob achieved earlier
  await board.setScore('alice', 2100, baseTime - 5000);
  await board.setScore('bob', 1500, baseTime - 4000);
  await board.setScore('carol', 1500, baseTime - 1000);
  await board.setScore('dave', 1200, baseTime - 3000);
  await board.setScore('eve', 950, baseTime - 2000);
  await board.setScore('frank', 800, baseTime - 1500);

  // 1. Top-K & deterministic tie-breaking
  const top4 = await board.getTopK(4);
  logger.info('04-leaderboard', 'Initial Top 4:', top4.map((e) => `#${e.rank} ${e.playerId}=${e.score}`));
  assertEqual(top4.length, 4, 'top-4 returns 4 entries');
  assertEqual(top4[0]?.playerId, 'alice', 'alice is #1');
  assertEqual(top4[1]?.playerId, 'bob', 'bob beats carol on tie because bob scored earlier');
  assertEqual(top4[2]?.playerId, 'carol', 'carol is #3 on tie');
  assertEqual(top4[1]?.score, 1500, 'decoded score for bob is exact 1500');

  // 2. Live score increment
  const updatedScore = await board.incrementScore('dave', 950, baseTime + 500);
  assertEqual(updatedScore, 2150, 'dave incremented from 1200 -> 2150');

  const daveRank = await board.getPlayerRank('dave');
  assertEqual(daveRank?.rank, 1, 'dave rises to #1 after increment');
  assertEqual(await board.getPlayerRank('ghost-player'), null, 'unknown player returns null rank');

  // 3. Nearby competitors window (+/- 1 around carol)
  const carolRank = await board.getPlayerRank('carol');
  const nearby = await board.getNearbyCompetitors('carol', 1);
  logger.info(
    '04-leaderboard',
    `Nearby competitors around carol (#${carolRank?.rank}):`,
    nearby.map((e) => `#${e.rank} ${e.playerId}=${e.score}`),
  );
  assertEqual(nearby.length, 3, 'radius=1 around middle player returns 3 entries');
  assertTrue(nearby.some((e) => e.playerId === 'carol'), 'nearby window includes target player');
  assertEqual(nearby[0]?.playerId, 'bob', 'rank above carol is bob');
  assertEqual(nearby[2]?.playerId, 'eve', 'rank below carol is eve');

  await cleanupPrefix(redis, USE_CASE_PREFIXES.leaderboard);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerification('04-realtime-leaderboards', runLeaderboardDemo)
    .catch((err) => {
      logger.error('04-realtime-leaderboards', 'Demo failed', err);
      process.exitCode = 1;
    })
    .finally(() => closeAllClients());
}
