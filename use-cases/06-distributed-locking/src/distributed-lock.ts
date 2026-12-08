import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { sleep } from '../../../shared/logger.js';

export interface LockHandle {
  resource: string;
  token: string;
  fencingToken: number;
}

export interface AcquireOptions {
  maxRetries?: number;
  retryDelayMs?: number;
}

/**
 * Atomic lock acquisition + monotonic fencing token:
 * Sets `KEYS[1]` only if absent (`NX`) with `PX` TTL, and atomically increments
 * `KEYS[2]` to issue a strictly increasing fencing token for downstream storage guards.
 */
const ACQUIRE_LOCK_LUA = `
local acquired = redis.call("SET", KEYS[1], ARGV[1], "PX", tonumber(ARGV[2]), "NX")
if not acquired then
  return 0
end
return redis.call("INCR", KEYS[2])
`;

/** Atomic check-and-delete: prevents a worker from deleting another owner's lock after TTL expiry. */
const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

/** Atomic check-and-extend heartbeat: refreshes TTL only if caller still owns the token. */
const EXTEND_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

export class DistributedLockManager {
  constructor(private readonly redis: Redis) {}

  private lockKey(resource: string): string {
    return buildKey(USE_CASE_PREFIXES.locking, 'lock', resource);
  }

  private fenceKey(resource: string): string {
    return buildKey(USE_CASE_PREFIXES.locking, 'fence', resource);
  }

  /** Attempts to acquire an exclusive lock with bounded jittered retries. */
  async acquire(
    resource: string,
    ttlMs: number,
    options: AcquireOptions = {},
  ): Promise<LockHandle | null> {
    const maxRetries = options.maxRetries ?? 10;
    const baseDelayMs = options.retryDelayMs ?? 35;
    const token = randomUUID();
    const lKey = this.lockKey(resource);
    const fKey = this.fenceKey(resource);

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const fencingToken = Number(
        await this.redis.eval(ACQUIRE_LOCK_LUA, 2, lKey, fKey, token, String(ttlMs)),
      );
      if (fencingToken > 0) {
        return { resource, token, fencingToken };
      }

      if (attempt < maxRetries) {
        const jitter = Math.floor(Math.random() * baseDelayMs);
        await sleep(baseDelayMs + jitter);
      }
    }

    return null;
  }

  /** Releases lock strictly if `token` still matches the stored owner value. */
  async release(resource: string, token: string): Promise<boolean> {
    const res = Number(
      await this.redis.eval(RELEASE_LOCK_LUA, 1, this.lockKey(resource), token),
    );
    return res === 1;
  }

  /** Extends lock TTL via atomic heartbeat if `token` still matches the owner. */
  async extend(resource: string, token: string, ttlMs: number): Promise<boolean> {
    const res = Number(
      await this.redis.eval(EXTEND_LOCK_LUA, 1, this.lockKey(resource), token, String(ttlMs)),
    );
    return res === 1;
  }

  /**
   * Executes `fn` inside a mutually exclusive critical section with optional
   * automatic heartbeat renewal and guaranteed safe release in `finally`.
   */
  async withLock<T>(
    resource: string,
    ttlMs: number,
    fn: (handle: LockHandle) => Promise<T>,
    options: AcquireOptions & { autoRenew?: boolean } = {},
  ): Promise<T> {
    const handle = await this.acquire(resource, ttlMs, options);
    if (!handle) {
      throw new Error(`Failed to acquire distributed lock for "${resource}"`);
    }

    let timer: NodeJS.Timeout | undefined;
    if (options.autoRenew) {
      const intervalMs = Math.max(50, Math.floor(ttlMs / 2));
      timer = setInterval(() => {
        void this.extend(resource, handle.token, ttlMs).catch(() => {
          // Heartbeat errors are non-fatal here; task completion/expiry handles state.
        });
      }, intervalMs);
      timer.unref();
    }

    try {
      return await fn(handle);
    } finally {
      if (timer) clearInterval(timer);
      await this.release(resource, handle.token);
    }
  }
}
