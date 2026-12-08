import type { Redis } from 'ioredis';
import { assertEqual, assertTrue } from '../../../shared/assert.js';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger } from '../../../shared/logger.js';
import { createRedisClient } from '../../../shared/redis-client.js';

interface EmailJob {
  id: string;
  to: string;
  template: string;
}

/**
 * Sub-demo (b): Reliable List Queue (`LPUSH` + `BLMOVE` processing list)
 * Uses `BLMOVE` (Redis 6.2+ replacement for `BRPOPLPUSH`) to atomically move
 * jobs into an in-flight `processing` list before `LREM` acknowledgment.
 */
export async function runListQueueSubDemo(producer: Redis): Promise<void> {
  const queueKey = buildKey(USE_CASE_PREFIXES.messaging, 'list', 'jobs');
  const processingKey = buildKey(USE_CASE_PREFIXES.messaging, 'list', 'processing');
  const worker = createRedisClient('05-list-worker');

  const jobs: EmailJob[] = [
    { id: 'job-1', to: 'a@example.com', template: 'welcome' },
    { id: 'job-2', to: 'b@example.com', template: 'receipt' },
    { id: 'job-3', to: 'c@example.com', template: 'password-reset' },
  ];

  // Producer pushes jobs to head (LEFT); workers pop from tail (RIGHT) -> FIFO
  for (const job of jobs) {
    await producer.lpush(queueKey, JSON.stringify(job));
  }
  assertEqual(await producer.llen(queueKey), 3, '3 jobs enqueued');

  // Simulate worker popping job-1 and crashing BEFORE calling LREM ack
  const crashedPayload = await worker.blmove(queueKey, processingKey, 'RIGHT', 'LEFT', 2);
  assertTrue(crashedPayload !== null, 'worker popped job-1 into processing list');
  assertEqual(await producer.llen(processingKey), 1, 'unacked job-1 stays safely in processing list');

  // Recovery step: inspect processing list and complete orphaned job-1
  const orphaned = await producer.lrange(processingKey, 0, -1);
  const completedIds: string[] = [];
  for (const raw of orphaned) {
    const parsed = JSON.parse(raw) as EmailJob;
    completedIds.push(parsed.id);
    await producer.lrem(processingKey, 1, raw);
  }

  // Healthy worker drains remaining jobs
  while (true) {
    const payload = await worker.blmove(queueKey, processingKey, 'RIGHT', 'LEFT', 1);
    if (!payload) break;
    const parsed = JSON.parse(payload) as EmailJob;
    completedIds.push(parsed.id);
    await worker.lrem(processingKey, 1, payload);
  }

  logger.info('05-list-queue', `Processed FIFO jobs with crash recovery: ${completedIds.join(' -> ')}`);
  assertEqual(completedIds.join(','), 'job-1,job-2,job-3', 'all jobs processed strictly in FIFO order');
  assertEqual(await producer.llen(queueKey), 0, 'main queue empty');
  assertEqual(await producer.llen(processingKey), 0, 'processing list empty');

  await worker.quit();
}
