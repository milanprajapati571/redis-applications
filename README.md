# Redis Core Use Cases — Production Engineering Monorepo

A self-contained, strongly typed **Node.js + TypeScript + `ioredis`** monorepo demonstrating the **7 real-world architectural patterns** of Redis 8 (`redis:8-alpine`), complete with atomic Lua scripts, crash-recovery flows, automated verification suites, and deep engineering guides in every folder.

---

## Use Case Navigation

| # | Use Case | Primary Data Structures | Key Redis Commands & Scripts | Guide |
| :-: | :--- | :--- | :--- | :--- |
| 01 | **Application & Database Caching** | `STRING` | `GET`, `SET EX` (jitter), `UNLINK`, `SET NX PX` + Lua release | [01-caching](./use-cases/01-caching/README.md) |
| 02 | **Session Management** | `HASH`, `SET` | `HSET`, `HGETALL`, `SADD`, `EXPIRE NX/GT`, Lua sliding touch, `UNLINK` | [02-session-management](./use-cases/02-session-management/README.md) |
| 03 | **API Rate Limiting** | `STRING`, `ZSET`, `HASH` | `INCR`+`PEXPIRE` (Lua), `ZREMRANGEBYSCORE`+`ZADD` (Lua), Token Bucket (Lua + `TIME`) | [03-rate-limiting](./use-cases/03-rate-limiting/README.md) |
| 04 | **Real-Time Leaderboards** | `ZSET` | `ZADD`, `ZREVRANGE WITHSCORES`, `ZREVRANK`, `ZSCORE`, Lua score encode | [04-realtime-leaderboards](./use-cases/04-realtime-leaderboards/README.md) |
| 05 | **Messaging, Queues & Streams** | Pub/Sub, `LIST`, `STREAM` | `PUBLISH`/`SUBSCRIBE`, `LPUSH`/`BLMOVE`/`LREM`, `XADD`/`XGROUP`/`XREADGROUP`/`XPENDING`/`XAUTOCLAIM`/`XACK` | [05-messaging-queues-streams](./use-cases/05-messaging-queues-streams/README.md) |
| 06 | **Distributed Locking** | `STRING` | `SET NX PX` + `INCR` fencing (Lua), Lua check-and-delete, Lua `PEXPIRE` heartbeat | [06-distributed-locking](./use-cases/06-distributed-locking/README.md) |
| 07 | **Geospatial & Fast Analytics** | Geo `ZSET`, `BITMAP`, `HYPERLOGLOG` | `GEOADD`, `GEOSEARCH`, `GEODIST`, `SETBIT`, `BITCOUNT`, `BITOP`, `PFADD`, `PFCOUNT`, `PFMERGE` | [07-geospatial-and-analytics](./use-cases/07-geospatial-and-analytics/README.md) |

---

## Redis Core Engineering Insights

### Why Redis Is Fast
1. **In-Memory Data Structures:** Reads and writes mutate RAM directly (`HASH`, `ZSET` skip lists, `Quicklist`, `Radix Tree`) rather than traversing B-Trees on SSD/HDD.
2. **Single-Threaded Command Execution Loop:** Commands execute sequentially without mutex/latch contention or context switching inside the core engine, making individual commands and **Lua scripts** inherently atomic.
3. **I/O Multiplexing:** Network sockets are handled asynchronously via `epoll`/`kqueue` (and threaded I/O for socket parsing/flushing), allowing tens of thousands of concurrent client connections with sub-millisecond p99 latency.
4. **Pipelining & Lua Atomicity:** Batching round-trips with `pipeline()` eliminates network RTT bottlenecks, while `EVAL` executes multi-step read-compute-write logic atomically inside Redis.

### Persistence: RDB vs. AOF
- **RDB (Redis Database Snapshots):** Compact point-in-time binary forks (`BGSAVE`). Fast restarts and great for backups, **but** loses data written between snapshot intervals (minutes).
- **AOF (Append-Only File):** Logs every write operation; with `appendfsync everysec` (configured in `docker-compose.yml`), worst-case crash data loss is capped at ~1 second. Redis 7/8 multi-part AOF merges base RDB + incremental AOF rewrites automatically.

### Eviction Policies (`maxmemory-policy`)
- **`noeviction` (Safe Default for Locks, Queues, Sessions, Streams):** Returns errors on writes when `maxmemory` is reached rather than silently dropping critical state. Used in `docker-compose.yml`.
- **`allkeys-lru` / `allkeys-lfu`:** Ideal for pure **cache** tiers—automatically evicts least-recently-used or least-frequently-used keys under memory pressure.
- **`volatile-lru` / `volatile-ttl`:** Evicts only keys that carry an explicit `EXPIRE` TTL, sparing persistent metadata keys.

### When NOT to Use Redis
- **Complex Relational Joins & Ad-Hoc Queries:** Redis has no query planner, foreign keys, or arbitrary `WHERE ... GROUP BY ...` across normalized entities (use PostgreSQL).
- **Datasets Larger Than RAM:** If working set + overhead cannot fit economically in memory, use disk-backed databases or NVMe engines.
- **Strict Multi-Node Linearizable Consensus:** Async Redis replication can lose acknowledged writes on sudden primary failover; use PostgreSQL, etcd, or ZooKeeper when strict linearizability is non-negotiable.
- **Long-Term Multi-TB Event Logs:** Use Kafka/Redpanda for multi-week petabyte replay rather than keeping terabytes in Redis Streams.

---

## Quick Start

### Prerequisites
- Node.js **v20+** (tested on Node v22)
- Docker & Docker Compose

### 1. Start Redis 8
```bash
cp .env.example .env   # optional; defaults work out of the box
docker compose up -d --wait
```

### 2. Install Dependencies & Typecheck
```bash
npm install
npm run typecheck
```

### 3. Run Individual Use Cases
```bash
npm run demo:01   # Caching & Stampede Defense
npm run demo:02   # Session Management
npm run demo:03   # Rate Limiting (Fixed, Sliding Log, Token Bucket)
npm run demo:04   # Real-Time Leaderboards
npm run demo:05   # Pub/Sub, List Queue & Streams
npm run demo:06   # Distributed Locking
npm run demo:07   # Geospatial, Bitmaps & HyperLogLog
```

### 4. Run the Full Verification Suite
```bash
npm run verify:all
```

---

## Key Naming & Production Hygiene

- **Strict Namespacing (`shared/keys.ts`):** Keys follow `<usecase>:<entity>:<id>` (e.g., `01-cache:product:p-101`, `03-ratelimit:token-bucket:ip-1`), guaranteeing zero collisions across services or demos.
- **TTL Discipline:** Caches, rate-limit buckets, locks, and sessions always carry explicit expirations (`EX`, `PX`, `PEXPIRE`)—and cache TTLs include jitter to avoid synchronized expiration storms.
- **Never Run `KEYS *` or `FLUSHALL` in Production:** Both block Redis's single-threaded event loop across the entire keyspace. This repo cleans up namespaces exclusively via cursor-based **`SCAN` + non-blocking `UNLINK`** (`cleanupPrefix()` in `shared/redis-client.ts`).
- **Isolate Blocking & Pub/Sub Connections:** Dedicated `ioredis` clients are used for `SUBSCRIBE`, `BLMOVE`, and blocking stream reads so standard command traffic is never stalled.
