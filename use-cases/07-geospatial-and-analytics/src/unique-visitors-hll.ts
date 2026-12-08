import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';

export interface HllMemoryComparison {
  exactCount: number;
  hllEstimate: number;
  errorPercent: number;
  hllBytes: number;
  setBytes: number;
  memorySavedPercent: number;
}

/**
 * HyperLogLog (`PFADD`, `PFCOUNT`, `PFMERGE`) unique-visitor analytics:
 * Estimates cardinality up to 2^64 elements with ~0.81% standard error
 * using at most 12 KB per key.
 */
export class UniqueVisitorHll {
  constructor(private readonly redis: Redis) {}

  private hllKey(channel: string): string {
    return buildKey(USE_CASE_PREFIXES.analytics, 'hll', channel);
  }

  async recordVisitors(channel: string, visitorIds: string[]): Promise<void> {
    if (visitorIds.length === 0) return;
    const key = this.hllKey(channel);
    const chunkSize = 500;
    for (let i = 0; i < visitorIds.length; i += chunkSize) {
      await this.redis.pfadd(key, ...visitorIds.slice(i, i + chunkSize));
    }
  }

  async estimateUnique(channel: string): Promise<number> {
    return this.redis.pfcount(this.hllKey(channel));
  }

  async mergeChannels(destChannel: string, sourceChannels: string[]): Promise<number> {
    const destKey = this.hllKey(destChannel);
    const sourceKeys = sourceChannels.map((c) => this.hllKey(c));
    await this.redis.pfmerge(destKey, ...sourceKeys);
    return this.redis.pfcount(destKey);
  }

  /** Benchmarks Redis RAM consumption of HyperLogLog vs. an exact `SET` for identical visitors. */
  async compareMemoryVsSet(visitorIds: string[]): Promise<HllMemoryComparison> {
    const hllKey = this.hllKey('bench-hll');
    const setKey = buildKey(USE_CASE_PREFIXES.analytics, 'set', 'bench-exact');

    const chunkSize = 500;
    for (let i = 0; i < visitorIds.length; i += chunkSize) {
      const slice = visitorIds.slice(i, i + chunkSize);
      await this.redis.pfadd(hllKey, ...slice);
      await this.redis.sadd(setKey, ...slice);
    }

    const [exactCount, hllEstimate, hllBytesRaw, setBytesRaw] = await Promise.all([
      this.redis.scard(setKey),
      this.redis.pfcount(hllKey),
      this.redis.memory('USAGE', hllKey) as Promise<number | null>,
      this.redis.memory('USAGE', setKey) as Promise<number | null>,
    ]);

    const hllBytes = Number(hllBytesRaw ?? 0);
    const setBytes = Number(setBytesRaw ?? 0);
    const errorPercent = Number((Math.abs(hllEstimate - exactCount) / Math.max(1, exactCount) * 100).toFixed(2));
    const memorySavedPercent = setBytes > 0 ? Number((((setBytes - hllBytes) / setBytes) * 100).toFixed(1)) : 0;

    return {
      exactCount,
      hllEstimate,
      errorPercent,
      hllBytes,
      setBytes,
      memorySavedPercent,
    };
  }
}
