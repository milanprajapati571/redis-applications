# Use Case 07: Geospatial Search, Bitmaps & HyperLogLog

## 1. Overview & Real-World Problem
Modern platforms need three fast, specialized capabilities that strain traditional databases:
1. **Proximity Queries ("drivers within 5 km"):** Bounding-box SQL + Haversine trig formulas scan wide index ranges and degrade under live driver location churn.
2. **Cohort Retention & DAU:** Computing "users active on Day 1 AND Day 2 AND Day 3" across millions of rows requires costly `JOIN`s or massive `GROUP BY` scans.
3. **Unique Visitor Counting:** `COUNT(DISTINCT visitor_id)` across tens of millions of page views exhausts RAM/CPU or requires heavy exact `SET`s.

Redis embeds **52-bit Geohash ZSETs**, **bit-addressable Strings (Bitmaps)**, and **probabilistic HyperLogLogs** directly into core memory operations.

---

## 2. Core Redis Concepts & Data Structures

| Capability | Backing Data Structure | Key Commands | Time Complexity | Memory Footprint |
| :--- | :--- | :--- | :--- | :--- |
| **Geo Radius Search** | `ZSET` (52-bit Geohash scores) | `GEOADD`, `GEOSEARCH`, `GEODIST` | `O(log N)` add, `O(N+log M)` filter | ~80 bytes / member |
| **DAU & Retention** | `STRING` (bit array) | `SETBIT`, `BITCOUNT`, `BITOP AND/OR` | `O(1)` bit set, `O(N)` bitwise scan | 1 bit / user (~12.5 MB for 100M users/day) |
| **Unique Visitors** | `STRING` (16,384 6-bit registers) | `PFADD`, `PFCOUNT`, `PFMERGE` | `O(1)` add/count | **<= 12 KB** per key (up to $2^{64}$ items!) |

---

## 3. Key Commands & Request Flow

### Geospatial (`GEOSEARCH` replaces deprecated `GEORADIUS`)
```text
GEOADD    07-analytics:geo:drivers -122.4110 37.7895 drv-1 ...
GEOSEARCH 07-analytics:geo:drivers FROMLONLAT -122.4075 37.7879 BYRADIUS 5 km ASC WITHDIST WITHCOORD
```

### Bitmaps (Cohort Retention)
```text
SETBIT   07-analytics:dau:2026-12-06 2 1
BITCOUNT 07-analytics:dau:2026-12-06
BITOP    AND 07-analytics:dau-op:retained 07-analytics:dau:2026-12-06 07-analytics:dau:2026-12-07 ...
```

### HyperLogLog (Cross-Channel Deduplicated Uniques)
```text
PFADD   07-analytics:hll:web vis-0 vis-1 ...
PFADD   07-analytics:hll:mobile vis-1000 ...
PFMERGE 07-analytics:hll:all-channels 07-analytics:hll:web 07-analytics:hll:mobile
PFCOUNT 07-analytics:hll:all-channels
```

---

## 4. Important Engineering Points & Pitfalls

1. **Sparse Bitmap Offset Bomb:** `SETBIT dau:today 1000000000 1` immediately allocates **~125 MB** of zero-padded string memory just to flip one bit! Never pass raw UUID hashes or sparse 64-bit snowflake IDs directly as bitmap offsets—use dense auto-incrementing integer IDs or shard into bucketed bitmaps.
2. **HyperLogLog Is Approximate (~0.81% Standard Error):** Never use `PFCOUNT` for billing, inventory, or financial totals. Use it for analytics dashboards, unique impressions, and cardinality monitoring.
3. **HyperLogLog Cannot Answer "Did User X Visit?":** Unlike a `SET` or Bloom Filter, HLL cannot test membership—it only estimates total cardinality.
4. **Geospatial Spherical Earth Approximation & Polar Distortion:** Redis uses a spherical Earth model (accurate within ~0.5% for most latitudes) and Web Mercator bounds (`[-85.05112878, +85.05112878]` latitude). Also keep driver location keys updated or use a separate TTL shadow key to prune stale drivers, since individual ZSET members have no per-member TTL.

---

## 5. Related Trade-offs & Production Tips

- **HLL vs. Exact `SET`:** For 5,000 unique strings, an exact `SET` consumes ~350+ KB while HLL uses ~14 KB (>95% savings). At 10M unique visitors, an exact `SET` explodes to ~700 MB whereas HLL stays fixed at **12 KB**.
- **`BITOP` Blocking Warning:** `BITOP` on huge bitmaps (e.g., 100 MB) runs synchronously on Redis's main thread. Keep bitmaps compact or run heavy cohort intersections on a read replica.
- **When to Reach for PostGIS / ClickHouse:** Use PostGIS for complex polygon intersections (`ST_Contains`, road routing), and ClickHouse/DuckDB for multi-dimensional OLAP slicing over petabyte event logs.

---

## 6. How to Run & Expected Output

```bash
npm run demo:07
```

**Expected Verification Output:**
- **Geo:** Returns 3 SF drivers within 5 km sorted ascending (`drv-1, drv-2, drv-3`) while excluding Oakland (`drv-4`).
- **Bitmaps:** Computes Day-1 DAU (`5`), 3-day `BITOP AND` retention (`2`), and 3-day `BITOP OR` active union (`8`).
- **HyperLogLog:** Merges overlapping `web` (1,500) + `mobile` (1,500) into ~2,500 deduplicated uniques, and proves >85% RAM savings vs. an exact `SET` across 5,000 visitors.
