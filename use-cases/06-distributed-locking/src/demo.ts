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
import { DistributedLockManager } from './distributed-lock.js';

/** Simulated shared booking inventory with async read-check-write delay (classic race trap). */
class SlotInventory {
  public remainingSlots: number;
  public readonly bookings: Array<{ workerId: string; fencingToken: number }> = [];
  private highestFencingToken = 0;

  constructor(initialSlots: number) {
    this.remainingSlots = initialSlots;
  }

  async tryBook(workerId: string, fencingToken: number): Promise<'booked' | 'sold_out'> {
    if (fencingToken <= this.highestFencingToken) {
      throw new Error(`Stale fencing token ${fencingToken} rejected (latest=${this.highestFencingToken})`);
    }
    this.highestFencingToken = fencingToken;

    // Simulated async DB read
    const current = this.remainingSlots;
    await sleep(25);
    if (current <= 0) {
      return 'sold_out';
    }
    // Simulated async DB write
    await sleep(25);
    this.remainingSlots = current - 1;
    this.bookings.push({ workerId, fencingToken });
    return 'booked';
  }
}

export async function runDistributedLockingDemo(): Promise<void> {
  const redis = createRedisClient('06-locking');
  await ensureRedisReady(redis);
  await cleanupPrefix(redis, USE_CASE_PREFIXES.locking);

  logger.section('Use Case 06: Distributed Locking (NX PX, Lua Check-and-Delete, Heartbeat)');

  const lockManager = new DistributedLockManager(redis);

  // 1. Ownership safety: Worker B cannot release or extend Worker A's lock
  const lockA = await lockManager.acquire('resource:alpha', 2000, { maxRetries: 0 });
  assertTrue(lockA !== null, 'worker A acquired resource:alpha');

  const stolenRelease = await lockManager.release('resource:alpha', 'wrong-owner-token');
  const stolenExtend = await lockManager.extend('resource:alpha', 'wrong-owner-token', 5000);
  assertEqual(stolenRelease, false, 'wrong token cannot release another owner lock');
  assertEqual(stolenExtend, false, 'wrong token cannot extend another owner lock');

  const validRelease = await lockManager.release('resource:alpha', lockA.token);
  assertTrue(validRelease, 'owner A releases lock cleanly');

  // 2. TTL extension / heartbeat test
  const shortLock = await lockManager.acquire('resource:heartbeat', 350, { maxRetries: 0 });
  assertTrue(shortLock !== null, 'acquired short 350ms lock');
  await sleep(180);
  const extended = await lockManager.extend('resource:heartbeat', shortLock.token, 600);
  assertTrue(extended, 'extended heartbeat before initial 350ms expiry');
  await sleep(250); // Total ~430ms > initial 350ms

  const contender = await lockManager.acquire('resource:heartbeat', 300, { maxRetries: 0 });
  assertEqual(contender, null, 'contender blocked because lock TTL was extended');
  await lockManager.release('resource:heartbeat', shortLock.token);

  // 3. Concurrent contention test: 10 workers race to book the last 1 available slot
  const inventory = new SlotInventory(1);
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, idx) => {
      const workerId = `worker-${idx + 1}`;
      return lockManager.withLock(
        'slot:vip-1',
        2000,
        (handle) => inventory.tryBook(workerId, handle.fencingToken),
        { maxRetries: 40, retryDelayMs: 35, autoRenew: true },
      );
    }),
  );

  const bookedCount = results.filter((r) => r === 'booked').length;
  const soldOutCount = results.filter((r) => r === 'sold_out').length;
  logger.info(
    '06-locking',
    `10-worker booking contention: booked=${bookedCount}, sold_out=${soldOutCount}, winner=${inventory.bookings[0]?.workerId}, fence=${inventory.bookings[0]?.fencingToken}`,
  );

  assertEqual(bookedCount, 1, 'strictly 1 worker books the last available slot');
  assertEqual(soldOutCount, 9, 'remaining 9 workers receive sold_out');
  assertEqual(inventory.remainingSlots, 0, 'inventory ends at exactly 0 (zero double-allocation)');
  assertEqual(inventory.bookings.length, 1, 'exactly 1 booking recorded');

  await cleanupPrefix(redis, USE_CASE_PREFIXES.locking);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerification('06-distributed-locking', runDistributedLockingDemo)
    .catch((err) => {
      logger.error('06-distributed-locking', 'Demo failed', err);
      process.exitCode = 1;
    })
    .finally(() => closeAllClients());
}
