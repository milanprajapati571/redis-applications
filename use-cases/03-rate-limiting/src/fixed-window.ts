import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { buildRateLimitHeaders, type RateLimitResult } from './types.js';

/**
 * Atomic Fixed Window Counter:
 * Increments the counter for the current window key and sets `PEXPIRE` on first hit
 * (healing missing TTLs if any existed) so a process crash never leaks an eternal counter.
 */
const FIXED_WINDOW_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])

local current = redis.call("INCR", key)
if current == 1 then
  redis.call("PEXPIRE", key, windowMs)
end

local pttl = redis.call("PTTL", key)
if pttl < 0 then
  pttl = windowMs
  redis.call("PEXPIRE", key, pttl)
end

local allowed = current <= limit and 1 or 0
local remaining = math.max(0, limit - current)
local retryAfterMs = allowed == 1 and 0 or pttl

return { allowed, remaining, pttl, retryAfterMs }
`;

export class FixedWindowRateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  async consume(subjectId: string): Promise<RateLimitResult> {
    const windowBucket = Math.floor(Date.now() / this.windowMs);
    const key = buildKey(USE_CASE_PREFIXES.rateLimit, 'fixed', subjectId, windowBucket);

    const [allowedRaw, remainingRaw, resetMsRaw, retryMsRaw] = (await this.redis.eval(
      FIXED_WINDOW_LUA,
      1,
      key,
      String(this.limit),
      String(this.windowMs),
    )) as [number, number, number, number];

    const allowed = allowedRaw === 1;
    const remaining = Number(remainingRaw);
    const resetInMs = Number(resetMsRaw);
    const retryAfterMs = Number(retryMsRaw);

    return {
      allowed,
      algorithm: 'fixed-window',
      limit: this.limit,
      remaining,
      resetInMs,
      retryAfterMs,
      headers: buildRateLimitHeaders(this.limit, remaining, resetInMs, retryAfterMs, allowed),
    };
  }
}
