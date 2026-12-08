import type { Redis } from 'ioredis';
import { assertEqual, assertTrue } from '../../../shared/assert.js';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger, sleep } from '../../../shared/logger.js';

function parseStreamFields(fields: string[]): Record<string, string> {
  const obj: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) {
    const k = fields[i];
    const v = fields[i + 1];
    if (k !== undefined && v !== undefined) {
      obj[k] = v;
    }
  }
  return obj;
}

/**
 * Sub-demo (c): Redis Streams (`XADD`, `XGROUP`, `XREADGROUP`, `XACK`, `XPENDING`, `XAUTOCLAIM`)
 * Demonstrates durable append-only event logs, consumer-group load distribution,
 * and automatic crash recovery of unacknowledged Pending Entries List (PEL) items.
 */
export async function runStreamsSubDemo(redis: Redis): Promise<void> {
  const streamKey = buildKey(USE_CASE_PREFIXES.messaging, 'stream', 'orders');
  const groupName = 'order-processors';

  // Create consumer group idempotently (MKSTREAM creates stream if absent)
  try {
    await redis.xgroup('CREATE', streamKey, groupName, '0', 'MKSTREAM');
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('BUSYGROUP')) {
      throw err;
    }
  }

  // Producer appends 4 events with approximate MAXLEN trimming
  const producedIds: string[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const id = await redis.xadd(
      streamKey,
      'MAXLEN',
      '~',
      1000,
      '*',
      'orderId',
      `ord-${100 + i}`,
      'amount',
      String(i * 25),
    );
    if (id) producedIds.push(id);
  }
  assertEqual(producedIds.length, 4, '4 events added to stream');

  // Consumer A reads 2 entries, acks #1, and crashes before acking #2
  const readA = (await redis.xreadgroup(
    'GROUP',
    groupName,
    'consumer-A',
    'COUNT',
    2,
    'STREAMS',
    streamKey,
    '>',
  )) as [string, [string, string[]][]][] | null;

  const entriesA = readA?.[0]?.[1] ?? [];
  assertEqual(entriesA.length, 2, 'consumer-A pulled 2 events');

  const firstEntryA = entriesA[0];
  const crashedEntryA = entriesA[1];
  assertTrue(firstEntryA !== undefined && crashedEntryA !== undefined, 'consumer-A entries exist');
  await redis.xack(streamKey, groupName, firstEntryA[0]);

  // Consumer B reads the remaining 2 new entries and acks both
  const readB = (await redis.xreadgroup(
    'GROUP',
    groupName,
    'consumer-B',
    'COUNT',
    5,
    'STREAMS',
    streamKey,
    '>',
  )) as [string, [string, string[]][]][] | null;

  const entriesB = readB?.[0]?.[1] ?? [];
  assertEqual(entriesB.length, 2, 'consumer-B pulled remaining 2 events');
  for (const [id] of entriesB) {
    await redis.xack(streamKey, groupName, id);
  }

  // Inspect XPENDING before recovery: 1 entry still pending on consumer-A
  const pendingSummary = (await redis.xpending(streamKey, groupName)) as [
    number,
    string | null,
    string | null,
    [string, string][] | null,
  ];
  const pendingCount = Number(pendingSummary[0]);
  logger.info('05-streams', `XPENDING before recovery: count=${pendingCount}, consumer=${JSON.stringify(pendingSummary[3])}`);
  assertEqual(pendingCount, 1, 'exactly 1 unacked message remains in PEL');

  // Wait > 80ms so idle time exceeds minIdleTime, then consumer-B reclaims via XAUTOCLAIM
  await sleep(100);
  const autoClaimResult = (await redis.xautoclaim(
    streamKey,
    groupName,
    'consumer-B',
    80,
    '0-0',
    'COUNT',
    10,
  )) as [string, [string, string[]][], string[]];

  const reclaimedEntries = autoClaimResult[1];
  assertEqual(reclaimedEntries.length, 1, 'consumer-B reclaimed 1 idle pending entry via XAUTOCLAIM');

  const reclaimed = reclaimedEntries[0];
  assertTrue(reclaimed !== undefined, 'reclaimed entry present');
  const fields = parseStreamFields(reclaimed[1]);
  logger.info('05-streams', `Recovered & acking ${reclaimed[0]} -> orderId=${fields['orderId']}`);
  assertEqual(fields['orderId'], 'ord-102', 'reclaimed entry matches consumer-A crashed message');

  await redis.xack(streamKey, groupName, reclaimed[0]);

  const pendingAfter = (await redis.xpending(streamKey, groupName)) as [number, ...unknown[]];
  assertEqual(Number(pendingAfter[0]), 0, 'XPENDING count drops to 0 after recovery XACK');
}
