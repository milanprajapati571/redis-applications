import { pathToFileURL } from 'node:url';
import { runVerification } from '../../../shared/assert.js';
import { USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger } from '../../../shared/logger.js';
import {
  cleanupPrefix,
  closeAllClients,
  createRedisClient,
  ensureRedisReady,
} from '../../../shared/redis-client.js';
import { runListQueueSubDemo } from './list-queue-demo.js';
import { runPubSubSubDemo } from './pubsub-demo.js';
import { runStreamsSubDemo } from './streams-demo.js';

export async function runMessagingDemo(): Promise<void> {
  const redis = createRedisClient('05-messaging');
  await ensureRedisReady(redis);
  await cleanupPrefix(redis, USE_CASE_PREFIXES.messaging);

  logger.section('Use Case 05: Messaging, Queues & Streams');

  logger.info('05-messaging', '--- (a) Pub/Sub Real-Time Broadcast ---');
  await runPubSubSubDemo(redis);

  logger.info('05-messaging', '--- (b) Reliable List Queue (LPUSH + BLMOVE) ---');
  await runListQueueSubDemo(redis);

  logger.info('05-messaging', '--- (c) Redis Streams (Consumer Group + XPENDING + XAUTOCLAIM) ---');
  await runStreamsSubDemo(redis);

  await cleanupPrefix(redis, USE_CASE_PREFIXES.messaging);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerification('05-messaging-queues-streams', runMessagingDemo)
    .catch((err) => {
      logger.error('05-messaging-queues-streams', 'Demo failed', err);
      process.exitCode = 1;
    })
    .finally(() => closeAllClients());
}
