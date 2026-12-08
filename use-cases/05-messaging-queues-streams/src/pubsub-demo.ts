import type { Redis } from 'ioredis';
import { assertEqual } from '../../../shared/assert.js';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger, sleep } from '../../../shared/logger.js';
import { createRedisClient } from '../../../shared/redis-client.js';

/**
 * Sub-demo (a): Redis Pub/Sub
 * Demonstrates real-time fan-out and proves fire-and-forget semantics
 * (offline/late subscribers miss messages published before they subscribed).
 */
export async function runPubSubSubDemo(publisher: Redis): Promise<void> {
  const channel = buildKey(USE_CASE_PREFIXES.messaging, 'pubsub', 'notifications');
  const subLive = createRedisClient('05-pubsub-live');
  const subLate = createRedisClient('05-pubsub-late');

  const liveReceived: string[] = [];
  const lateReceived: string[] = [];

  subLive.on('message', (_ch, msg) => liveReceived.push(msg));
  subLate.on('message', (_ch, msg) => lateReceived.push(msg));

  await subLive.subscribe(channel);
  await sleep(30);

  // Publish event #1 while only subLive is online
  const delivered1 = await publisher.publish(channel, 'evt-1:order-created');
  await sleep(30);

  // subLate connects afterward
  await subLate.subscribe(channel);
  await sleep(30);

  const delivered2 = await publisher.publish(channel, 'evt-2:payment-captured');
  const delivered3 = await publisher.publish(channel, 'evt-3:order-shipped');
  await sleep(50);

  logger.info(
    '05-pubsub',
    `Delivered counts: evt1=${delivered1}, evt2=${delivered2}, evt3=${delivered3} | live=${liveReceived.length}, late=${lateReceived.length}`,
  );

  assertEqual(delivered1, 1, 'evt-1 reaches only 1 active subscriber');
  assertEqual(delivered2, 2, 'evt-2 reaches both subscribers');
  assertEqual(liveReceived.length, 3, 'live subscriber receives all 3 events');
  assertEqual(lateReceived.length, 2, 'late subscriber misses evt-1 (no persistence)');

  await subLive.unsubscribe(channel);
  await subLate.unsubscribe(channel);
  await subLive.quit();
  await subLate.quit();
}
