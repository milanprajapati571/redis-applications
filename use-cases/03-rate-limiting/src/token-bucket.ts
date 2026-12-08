import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { buildRateLimitHeaders, type RateLimitResult } from './types.js';

/**
 * Atomic Token Bucket Rate Limiter (Hash + Lua):
 * Uses Redis server `TIME` to compute elapsed refill since `lastRefillMs`.
 * Supports configurable burst `capacity` and continuous `refillTokensPerSec`.
 */
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillPerMs = tonumber(ARGV[2])
local requested = tonumber(ARGV[3])

local t = redis.call("TIME")
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local state = redis.call("HMGET", key, "tokens", "lastRefillMs")
local tokens = tonumber(state[1])
local lastRefillMs = tonumber(state[2])

if tokens == nil or lastRefillMs == nil then
  tokens = capacity
  lastRefillMs = nowMs
else
  local elapsedMs = math.max(0, nowMs - lastRefillMs)
  tokens = math.min(capacity, tokens + elapsedMs * refillPerMs)
  lastRefillMs = nowMs
end

local allowed = 0
local retryAfterMs = 0

if tokens >= requested then
  tokens = tokens - requested
  allowed = 1
else
  local deficit = requested - tokens
  retryAfterMs = math.ceil(deficit / refillPerMs)
end

local ttlMs = math.max(1000, math.ceil((capacity / refillPerMs) * 2))
redis.call("HSET", key, "tokens", string.format("%.6f", tokens), "lastRefillMs", tostring(lastRefillMs))
redis.call("PEXPIRE", key, ttlMs)

local resetToFullMs = math.ceil((capacity - tokens) / refillPerMs)
return { allowed, math.floor(tokens), resetToFullMs, retryAfterMs }
`;

export class TokenBucketRateLimiter {
  private readonly refillPerMs: number;

  constructor(
    private readonly redis: Redis,
    private readonly capacity: number,
    private readonly refillTokensPerSec: number,
  ) {
    this.refillPerMs = refillTokensPerSec / 1000;
  }

  async consume(subjectId: string, tokensToConsume = 1): Promise<RateLimitResult> {
    const key = buildKey(USE_CASE_PREFIXES.rateLimit, 'token-bucket', subjectId);

    const [allowedRaw, remainingRaw, resetMsRaw, retryMsRaw] = (await this.redis.eval(
      TOKEN_BUCKET_LUA,
      1,
      key,
      String(this.capacity),
      String(this.refillPerMs),
      String(tokensToConsume),
    )) as [number, number, number, number];

    const allowed = allowedRaw === 1;
    const remaining = Number(remainingRaw);
    const resetInMs = Number(resetMsRaw);
    const retryAfterMs = Number(retryMsRaw);

    return {
      allowed,
      algorithm: 'token-bucket',
      limit: this.capacity,
      remaining,
      resetInMs,
      retryAfterMs,
      headers: buildRateLimitHeaders(this.capacity, remaining, resetInMs, retryAfterMs, allowed),
    };
  }
}
