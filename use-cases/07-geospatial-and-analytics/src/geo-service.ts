import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';

export interface NearbyEntity {
  id: string;
  distanceKm: number;
  longitude: number;
  latitude: number;
}

/**
 * Geospatial radius search service powered by Redis `GEOADD` and `GEOSEARCH`
 * (stored internally as 52-bit Geohashes inside a Sorted Set).
 */
export class GeoSearchService {
  private readonly geoKey: string;

  constructor(
    private readonly redis: Redis,
    namespace = 'drivers',
  ) {
    this.geoKey = buildKey(USE_CASE_PREFIXES.analytics, 'geo', namespace);
  }

  async addLocations(items: Array<{ id: string; longitude: number; latitude: number }>): Promise<number> {
    if (items.length === 0) return 0;
    const args: Array<string | number> = [];
    for (const item of items) {
      args.push(item.longitude, item.latitude, item.id);
    }
    return this.redis.geoadd(this.geoKey, ...args);
  }

  /** Finds entities within `radiusKm` of `(longitude, latitude)` sorted nearest-first. */
  async findNearby(
    longitude: number,
    latitude: number,
    radiusKm: number,
    limit = 20,
  ): Promise<NearbyEntity[]> {
    const raw = (await this.redis.call(
      'GEOSEARCH',
      this.geoKey,
      'FROMLONLAT',
      String(longitude),
      String(latitude),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'COUNT',
      String(limit),
      'WITHDIST',
      'WITHCOORD',
    )) as Array<[string, string, [string, string]]>;

    return raw.map(([id, distStr, [lonStr, latStr]]) => ({
      id,
      distanceKm: Number(distStr),
      longitude: Number(lonStr),
      latitude: Number(latStr),
    }));
  }

  async distanceKm(idA: string, idB: string): Promise<number | null> {
    const raw = (await this.redis.call('GEODIST', this.geoKey, idA, idB, 'km')) as string | null;
    return raw !== null ? Number(raw) : null;
  }
}
