import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';

export interface LeaderboardEntry {
  rank: number; // 1-based human rank
  playerId: string;
  score: number;
  rawEncodedScore: number;
}

const TIE_SCALE = 10_000_000_000; // 10^10 -> 1ms tie precision across ~115 days, max primary score 900,719
const MAX_OFFSET_MS = TIE_SCALE - 1;
const MAX_SAFE_PRIMARY_SCORE = Math.floor(Number.MAX_SAFE_INTEGER / TIE_SCALE);

/**
 * Atomic score increment with deterministic tie-breaking:
 * Reads existing encoded score, extracts primary score, adds `delta`,
 * and writes back newly encoded `(newScore * TIE_SCALE + (MAX_OFFSET_MS - offsetMs))`.
 */
const INCREMENT_SCORE_LUA = `
local key = KEYS[1]
local member = ARGV[1]
local delta = tonumber(ARGV[2])
local tieScale = tonumber(ARGV[3])
local maxOffset = tonumber(ARGV[4])
local offsetMs = tonumber(ARGV[5])

local currentEncoded = redis.call("ZSCORE", key, member)
local currentPrimary = 0
if currentEncoded then
  currentPrimary = math.floor(tonumber(currentEncoded) / tieScale)
end

local newPrimary = math.max(0, currentPrimary + delta)
local newEncoded = newPrimary * tieScale + (maxOffset - offsetMs)
redis.call("ZADD", key, newEncoded, member)

return { tostring(newPrimary), tostring(newEncoded) }
`;

/**
 * Real-time Redis Sorted Set (`ZSET`) leaderboard supporting:
 * - Deterministic tie-breaking (earlier achiever ranks strictly higher)
 * - Atomic score increments via Lua
 * - Top-K queries, individual 1-based rank lookups, and nearby-competitor windows
 */
export class RealtimeLeaderboard {
  private readonly boardKey: string;
  private readonly seasonStartMs: number;

  constructor(
    private readonly redis: Redis,
    boardName = 'global',
    seasonStartMs?: number,
  ) {
    this.boardKey = buildKey(USE_CASE_PREFIXES.leaderboard, 'board', boardName);
    const now = new Date();
    this.seasonStartMs =
      seasonStartMs ?? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0);
  }

  /**
   * Encodes `(primaryScore, achievedAtMs)` into an exact IEEE 754 safe integer:
   * higher primary score wins; on exact ties, smaller `achievedAtMs` yields a larger
   * inverted suffix `(MAX_OFFSET_MS - offsetMs)` so the earlier achiever ranks higher.
   */
  public encodeScore(primaryScore: number, achievedAtMs = Date.now()): number {
    if (!Number.isInteger(primaryScore) || primaryScore < 0 || primaryScore > MAX_SAFE_PRIMARY_SCORE) {
      throw new Error(`Score must be an integer in [0, ${MAX_SAFE_PRIMARY_SCORE}], got ${primaryScore}`);
    }
    const offsetMs = Math.min(MAX_OFFSET_MS, Math.max(0, Math.floor(achievedAtMs - this.seasonStartMs)));
    return primaryScore * TIE_SCALE + (MAX_OFFSET_MS - offsetMs);
  }

  public decodeScore(encodedScore: number): number {
    return Math.floor(encodedScore / TIE_SCALE);
  }

  async setScore(playerId: string, score: number, achievedAtMs = Date.now()): Promise<number> {
    const encoded = this.encodeScore(score, achievedAtMs);
    await this.redis.zadd(this.boardKey, encoded, playerId);
    return encoded;
  }

  async incrementScore(playerId: string, delta: number, achievedAtMs = Date.now()): Promise<number> {
    const offsetMs = Math.min(MAX_OFFSET_MS, Math.max(0, Math.floor(achievedAtMs - this.seasonStartMs)));
    const [newPrimaryStr] = (await this.redis.eval(
      INCREMENT_SCORE_LUA,
      1,
      this.boardKey,
      playerId,
      String(delta),
      String(TIE_SCALE),
      String(MAX_OFFSET_MS),
      String(offsetMs),
    )) as [string, string];
    return Number(newPrimaryStr);
  }

  async getTopK(k: number): Promise<LeaderboardEntry[]> {
    if (k <= 0) return [];
    const raw = await this.redis.zrevrange(this.boardKey, 0, k - 1, 'WITHSCORES');
    return this.parseRangeWithScores(raw, 1);
  }

  /** Returns 1-based rank (`null` if player is not on the leaderboard). */
  async getPlayerRank(playerId: string): Promise<LeaderboardEntry | null> {
    const pipeline = this.redis.pipeline();
    pipeline.zrevrank(this.boardKey, playerId);
    pipeline.zscore(this.boardKey, playerId);
    const res = await pipeline.exec();

    const zeroBasedRank = res?.[0]?.[1] as number | null | undefined;
    const rawScore = res?.[1]?.[1] as string | null | undefined;
    if (zeroBasedRank === null || zeroBasedRank === undefined || !rawScore) {
      return null;
    }

    const encoded = Number(rawScore);
    return {
      rank: zeroBasedRank + 1,
      playerId,
      score: this.decodeScore(encoded),
      rawEncodedScore: encoded,
    };
  }

  /** Returns players within `[rank - radius, rank + radius]` centered on `playerId`. */
  async getNearbyCompetitors(playerId: string, radius = 2): Promise<LeaderboardEntry[]> {
    const zeroBasedRank = await this.redis.zrevrank(this.boardKey, playerId);
    if (zeroBasedRank === null) return [];

    const start = Math.max(0, zeroBasedRank - radius);
    const stop = zeroBasedRank + radius;
    const raw = await this.redis.zrevrange(this.boardKey, start, stop, 'WITHSCORES');
    return this.parseRangeWithScores(raw, start + 1);
  }

  async totalPlayers(): Promise<number> {
    return this.redis.zcard(this.boardKey);
  }

  private parseRangeWithScores(raw: string[], startingRank: number): LeaderboardEntry[] {
    const entries: LeaderboardEntry[] = [];
    for (let i = 0; i < raw.length; i += 2) {
      const playerId = raw[i];
      const rawScore = raw[i + 1];
      if (playerId === undefined || rawScore === undefined) continue;
      const encoded = Number(rawScore);
      entries.push({
        rank: startingRank + i / 2,
        playerId,
        score: this.decodeScore(encoded),
        rawEncodedScore: encoded,
      });
    }
    return entries;
  }
}
