import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';

/**
 * Bitmap-backed Daily Active Users (DAU) & retention analytics:
 * Each integer user offset occupies 1 bit (`SETBIT`), enabling `BITCOUNT`
 * and multi-day `BITOP AND` / `BITOP OR` cohort calculations in microseconds.
 */
export class DauBitmapAnalytics {
  constructor(private readonly redis: Redis) {}

  private dayKey(dateIso: string): string {
    return buildKey(USE_CASE_PREFIXES.analytics, 'dau', dateIso);
  }

  async markActive(dateIso: string, userOffsets: number[]): Promise<void> {
    if (userOffsets.length === 0) return;
    const key = this.dayKey(dateIso);
    const pipeline = this.redis.pipeline();
    for (const offset of userOffsets) {
      pipeline.setbit(key, offset, 1);
    }
    await pipeline.exec();
  }

  async isActive(dateIso: string, userOffset: number): Promise<boolean> {
    const bit = await this.redis.getbit(this.dayKey(dateIso), userOffset);
    return bit === 1;
  }

  async getDauCount(dateIso: string): Promise<number> {
    return this.redis.bitcount(this.dayKey(dateIso));
  }

  /** Computes exact number of users active on EVERY date in `dates` (`BITOP AND`). */
  async countRetainedUsers(dates: string[], resultName: string): Promise<number> {
    if (dates.length === 0) return 0;
    const destKey = buildKey(USE_CASE_PREFIXES.analytics, 'dau-op', resultName);
    const sourceKeys = dates.map((d) => this.dayKey(d));
    await this.redis.bitop('AND', destKey, ...sourceKeys);
    return this.redis.bitcount(destKey);
  }

  /** Computes exact number of users active on AT LEAST ONE date in `dates` (`BITOP OR`). */
  async countUnionActiveUsers(dates: string[], resultName: string): Promise<number> {
    if (dates.length === 0) return 0;
    const destKey = buildKey(USE_CASE_PREFIXES.analytics, 'dau-op', resultName);
    const sourceKeys = dates.map((d) => this.dayKey(d));
    await this.redis.bitop('OR', destKey, ...sourceKeys);
    return this.redis.bitcount(destKey);
  }
}
