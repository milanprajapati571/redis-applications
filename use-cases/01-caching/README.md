# Use Case 01: Application & Database Caching

## 1. Overview & Real-World Problem
Relational databases (PostgreSQL, MySQL) and document stores persist data to disk, perform query planning, acquire row/page locks, and often saturate CPU/IOPS under read-heavy traffic (e.g., product catalogs, user profiles, configuration objects). When 95%+ of traffic is repetitive reads of hot entities, hitting the primary database on every request inflates p99 latency and forces expensive vertical scaling.

Redis solves this by placing an in-memory **Cache-Aside** layer in front of the primary database—serving repeated reads in sub-millisecond time while keeping the database as the durable source of truth.

---

## 2. Core Redis Concepts & Data Structures

| Concept / Feature | Redis Data Structure | Time Complexity | Role |
| :--- | :--- | :--- | :--- |
| Cached payload | `STRING` (JSON / MsgPack) | `GET` `O(1)`, `SET` `O(1)` | Stores serialized entity with TTL |
| Distributed rebuild mutex | `STRING` (`SET NX PX`) | `O(1)` | Prevents concurrent DB thundering herd |
| Negative sentinel | `STRING` (`__NULL__`) | `O(1)` | Blocks repeated lookups for missing IDs |
| Non-blocking invalidation | `UNLINK` | `O(1)` sync + async free | Frees memory asynchronously without blocking event loop |

---

## 3. Key Commands & Request Flow

### Cache-Aside Read + Stampede Defense
```text
Client ──► GET 01-cache:product:p-101
              │
              ├─ Hit ("__NULL__") ──► Return null (negative cache hit)
              ├─ Hit (JSON)       ──► Deserialize & return (~1ms)
              └─ Miss (nil)       ──► In-process single-flight coalesce
                                        │
                                        ▼
                                 SET 01-cache:lock:product:p-101 <uuid> PX 3000 NX
                                   ├─ OK  ──► Re-check GET ─► Query DB (~150ms)
                                   │          ─► SET key <json> EX (baseTTL + jitter)
                                   │          ─► Lua release lock (GET==token ? DEL)
                                   └─ nil ──► Sleep 25ms & poll GET until populated
```

### Atomic Lock Release (Lua)
```lua
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
```

### Write Invalidation
On mutation:
1. Update the primary database first (source of truth).
2. Execute `UNLINK 01-cache:product:<id>` so subsequent reads fetch fresh state.

---

## 4. Important Engineering Points & Pitfalls

1. **Cache Stampede (Thundering Herd):** When a hot key expires or starts cold under heavy concurrency, hundreds of requests miss simultaneously and slam the DB. This implementation prevents it at two layers: local **single-flight promise coalescing** within one Node process, and a **distributed Redis mutex** (`SET NX PX`) across instances.
2. **Cache Avalanche:** If thousands of keys are warmed at boot with an identical TTL (`EX 3600`), they expire at the exact same second. Adding **random TTL jitter** (`baseTTL + random(0..jitter)`) spreads expirations smoothly over time.
3. **Cache Penetration:** Attackers or bugs requesting non-existent IDs (`product:-1`) bypass the cache every time. Caching a short-lived **`__NULL__` sentinel** (e.g., 5–30s) stops missing-ID traffic from reaching the DB. (At massive scale, pair with a Bloom filter.)
4. **Why Invalidate Instead of Update-Cache on Write?** Updating the cache blindly after a DB write risks race conditions under concurrent writes (`Write A -> Write B -> Cache B -> Cache A` leaves stale data permanently until TTL). **Write-to-DB then `UNLINK`** shrinks the inconsistency window dramatically.
5. **Hot Keys:** A single viral key hitting 200k RPS can saturate one Redis shard's single thread. Mitigate with short local in-memory L1 caches (100–500ms) or read replicas.

---

## 5. Related Trade-offs & Production Tips

- **Eviction Policy:** For dedicated cache clusters, use `allkeys-lru` or `allkeys-lfu` so Redis evicts cold entries rather than returning `OOM` errors. Keep `noeviction` on instances that also store locks, queues, or sessions.
- **Memory Sizing:** Account for Redis object overhead (~60–90 bytes per key + value size). Use `UNLINK` instead of `DEL` for large payloads so memory reclamation runs on a background bio thread.
- **Serialization:** JSON is debuggable and fast in V8; for high-throughput binary blobs or large arrays, consider MessagePack or Protocol Buffers with optional compression (`zstd`/`gzip`) above ~1 KB.

---

## 6. How to Run & Expected Output

Ensure Redis is running (`docker compose up -d`), then execute:

```bash
npm run demo:01
```

**Expected Verification Output:**
- Cold read (`db_miss_populated`) takes ~150ms; warm read (`cache_hit`) takes <5ms.
- 8 concurrent simulated app pods hitting cold `p-102` trigger **exactly 1** DB query (`populated=1, cache_hits=7`).
- Updating `p-101` invalidates the cache and returns the updated price on the next read.
- Missing ID `p-nonexistent` hits DB once, then serves from `negative_cache_hit`.
- After waiting past the jittered TTL, `p-101` expires and re-populates from the DB.
