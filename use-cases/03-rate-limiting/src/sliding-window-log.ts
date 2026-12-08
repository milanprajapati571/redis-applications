import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { buildRateLimitHeaders, type RateLimitResult } from './types.js';

/**
 * Atomic Sliding Window Log (Sorted Set):
 * Uses Redis server `TIME` to eliminate client clock skew.
 * Evicts timestamps outside `[now - windowMs, now]`, checks cardinality,
 * and records the request ONLY when allowed (rejected traffic does not consume quota).
 */
const SLIDING_WINDOW_LOG_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local memberId = ARGV[3]

local t = redis.call("TIME")
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local windowStart = nowMs - windowMs

redis.call("ZREMRANGEBYSCORE", key, "-inf", "(" .. windowStart)
local count = redis.call("ZCARD", key)

if count < limit then
  redis.call("ZADD", key, nowMs, nowMs .. ":" .. memberId)
  redis.call("PEXPIRE", key, windowMs)
  local remaining = limit - count - 1
  return { 1, remaining, windowMs, 0 }
end

local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
local retryAfterMs = windowMs
if oldest[2] then
  retryAfterMs = math.max(1, tonumber(oldest[2]) + windowMs - nowMs)
end

return { 0, 0, retryAfterMs, retryAfterMs }
`;

export class SlidingWindowLogRateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  async consume(subjectId: string): Promise<RateLimitResult> {
    const key = buildKey(USE_CASE_PREFIXES.rateLimit, 'sliding-log', subjectId);
    const memberId = randomUUID();

    const [allowedRaw, remainingRaw, resetMsRaw, retryMsRaw] = (await this.redis.eval(
      SLIDING_WINDOW_LOG_LUA,
      1,
      key,
      String(this.limit),
      String(this.windowMs),
      memberId,
    )) as [number, number, number, number];

    const allowed = allowedRaw === 1;
    const remaining = Number(remainingRaw);
    const resetInMs = Number(resetMsRaw);
    const retryAfterMs = Number(retryMsRaw);

    return {
      allowed,
      algorithm: 'sliding-window-log',
      limit: this.limit,
      remaining,
      resetInMs,
      retryAfterMs,
      headers: buildRateLimitHeaders(this.limit, remaining, resetInMs, retryAfterMs, allowed),
    };
  }
}
