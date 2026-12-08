import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger, sleep } from '../../../shared/logger.js';

export interface Product {
  id: string;
  name: string;
  priceCents: number;
  stock: number;
  updatedAt: string;
}

export interface CacheReadResult<T> {
  value: T | null;
  source: 'cache_hit' | 'negative_cache_hit' | 'db_miss_populated' | 'db_miss_not_found';
}

export interface CacheOptions {
  /** Base TTL in seconds for positive cache entries. */
  baseTtlSeconds?: number;
  /** Maximum random jitter in seconds added to baseTTL to prevent cache avalanche. */
  jitterSeconds?: number;
  /** Short TTL in seconds for negative ("not found") sentinel entries. */
  negativeTtlSeconds?: number;
  /** Distributed mutex TTL in ms used during stampede protection. */
  stampedeLockMs?: number;
  /** Disable local in-process single-flight so distributed Redis mutex can be tested directly. */
  disableLocalSingleFlight?: boolean;
}

const NULL_SENTINEL = '__NULL__';

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

/**
 * Simulated slow relational database (e.g., PostgreSQL) with artificial read latency
 * and call counters to prove cache-hit savings and stampede protection.
 */
export class SimulatedProductDb {
  private readonly rows = new Map<string, Product>();
  public readCount = 0;
  public writeCount = 0;

  constructor(private readonly latencyMs = 150) {
    const now = new Date().toISOString();
    this.rows.set('p-101', {
      id: 'p-101',
      name: 'Mechanical Keyboard',
      priceCents: 14900,
      stock: 42,
      updatedAt: now,
    });
    this.rows.set('p-102', {
      id: 'p-102',
      name: 'Ergonomic Mouse',
      priceCents: 7900,
      stock: 18,
      updatedAt: now,
    });
  }

  async findById(id: string): Promise<Product | null> {
    this.readCount += 1;
    await sleep(this.latencyMs);
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async updatePrice(id: string, priceCents: number): Promise<Product | null> {
    this.writeCount += 1;
    await sleep(Math.floor(this.latencyMs / 2));
    const existing = this.rows.get(id);
    if (!existing) return null;
    const updated: Product = {
      ...existing,
      priceCents,
      updatedAt: new Date().toISOString(),
    };
    this.rows.set(id, updated);
    return { ...updated };
  }
}

/**
 * Production-style Cache-Aside service implementing:
 * - Jittered TTL (prevents cache avalanche)
 * - Write invalidation (`UNLINK`)
 * - Two-layer stampede defense (in-process single-flight + distributed Redis mutex)
 * - Negative sentinel caching (prevents cache penetration)
 */
export class ProductCacheService {
  private readonly inFlight = new Map<string, Promise<CacheReadResult<Product>>>();
  private readonly baseTtlSeconds: number;
  private readonly jitterSeconds: number;
  private readonly negativeTtlSeconds: number;
  private readonly stampedeLockMs: number;
  private readonly disableLocalSingleFlight: boolean;

  constructor(
    private readonly redis: Redis,
    private readonly db: SimulatedProductDb,
    private readonly instanceName = 'app',
    options: CacheOptions = {},
  ) {
    this.baseTtlSeconds = options.baseTtlSeconds ?? 30;
    this.jitterSeconds = options.jitterSeconds ?? 5;
    this.negativeTtlSeconds = options.negativeTtlSeconds ?? 5;
    this.stampedeLockMs = options.stampedeLockMs ?? 3000;
    this.disableLocalSingleFlight = options.disableLocalSingleFlight ?? false;
  }

  private itemKey(id: string): string {
    return buildKey(USE_CASE_PREFIXES.caching, 'product', id);
  }

  private lockKey(id: string): string {
    return buildKey(USE_CASE_PREFIXES.caching, 'lock', 'product', id);
  }

  /** Computes `baseTTL + [0..jitter]` seconds to stagger expirations across keys. */
  public computeJitteredTtl(): number {
    const jitter = this.jitterSeconds > 0 ? Math.floor(Math.random() * (this.jitterSeconds + 1)) : 0;
    return this.baseTtlSeconds + jitter;
  }

  /** Reads product via cache-aside with stampede protection. */
  async getProduct(id: string): Promise<CacheReadResult<Product>> {
    const cached = await this.readFromCache(id);
    if (cached) return cached;

    if (!this.disableLocalSingleFlight) {
      const existingFlight = this.inFlight.get(id);
      if (existingFlight) {
        logger.debug('01-caching', `[${this.instanceName}] Coalesced onto in-flight single-flight for ${id}`);
        return existingFlight;
      }
    }

    const promise = this.loadWithDistributedMutex(id);
    if (!this.disableLocalSingleFlight) {
      this.inFlight.set(id, promise);
    }

    try {
      return await promise;
    } finally {
      this.inFlight.delete(id);
    }
  }

  /** Updates DB first (source of truth), then invalidates cache key via non-blocking UNLINK. */
  async updateProductPrice(id: string, newPriceCents: number): Promise<Product | null> {
    const updated = await this.db.updatePrice(id, newPriceCents);
    await this.redis.unlink(this.itemKey(id));
    logger.info('01-caching', `[${this.instanceName}] DB updated & invalidated cache for ${id}`);
    return updated;
  }

  async getRemainingTtlSeconds(id: string): Promise<number> {
    return this.redis.ttl(this.itemKey(id));
  }

  private async readFromCache(id: string): Promise<CacheReadResult<Product> | null> {
    const raw = await this.redis.get(this.itemKey(id));
    if (raw === null) return null;

    if (raw === NULL_SENTINEL) {
      return { value: null, source: 'negative_cache_hit' };
    }

    try {
      return { value: JSON.parse(raw) as Product, source: 'cache_hit' };
    } catch {
      // Corrupt payload: evict and fall back to DB.
      await this.redis.unlink(this.itemKey(id));
      return null;
    }
  }

  private async loadWithDistributedMutex(id: string): Promise<CacheReadResult<Product>> {
    const key = this.itemKey(id);
    const lKey = this.lockKey(id);
    const token = randomUUID();

    const maxAttempts = 25;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const acquired = await this.redis.set(lKey, token, 'PX', this.stampedeLockMs, 'NX');
      if (acquired === 'OK') {
        try {
          // Double-check cache after acquiring lock in case another worker just populated it.
          const rechecked = await this.readFromCache(id);
          if (rechecked) return rechecked;

          const dbProduct = await this.db.findById(id);
          if (dbProduct) {
            const ttl = this.computeJitteredTtl();
            await this.redis.set(key, JSON.stringify(dbProduct), 'EX', ttl);
            return { value: dbProduct, source: 'db_miss_populated' };
          }

          await this.redis.set(key, NULL_SENTINEL, 'EX', this.negativeTtlSeconds);
          return { value: null, source: 'db_miss_not_found' };
        } finally {
          await this.redis.eval(RELEASE_LOCK_LUA, 1, lKey, token);
        }
      }

      // Another worker holds the rebuild lock; wait briefly and poll cache.
      await sleep(25);
      const populated = await this.readFromCache(id);
      if (populated) {
        return populated;
      }
    }

    // Fallback if lock holder stalled beyond wait window: query DB directly without breaking availability.
    const fallback = await this.db.findById(id);
    if (fallback) {
      await this.redis.set(key, JSON.stringify(fallback), 'EX', this.computeJitteredTtl());
      return { value: fallback, source: 'db_miss_populated' };
    }
    return { value: null, source: 'db_miss_not_found' };
  }
}
