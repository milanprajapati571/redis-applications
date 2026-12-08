# Use Case 03: API Rate Limiting

## 1. Overview & Real-World Problem
Public APIs, login endpoints, and LLM gateways must protect downstream services from abuse, scraping, and noisy-neighbor spikes. A primary database cannot absorb thousands of rate-check `SELECT`/`UPDATE` transactions per second without locking hot rows, while per-process in-memory limiters fail when traffic is load-balanced across multiple stateless pods.

Redis provides a shared, sub-millisecond, **atomic** counter/state plane across all API gateway instances—and **Lua scripting** ensures check-and-update logic executes without race conditions.

---

## 2. Core Redis Concepts & Data Structures

| Algorithm | Data Structure | Time Complexity | Memory per Subject | Burst / Precision Profile |
| :--- | :--- | :--- | :--- | :--- |
| **Fixed Window** | `STRING` (`INCR` + `PEXPIRE`) | `O(1)` | ~80 bytes | Allows up to `2×` limit across window boundaries |
| **Sliding Window Log** | `ZSET` (`ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`) | `O(log N + M)` | `O(limit)` timestamps | Exact rolling window; higher memory at large limits |
| **Token Bucket** | `HASH` (`tokens`, `lastRefillMs`) + Lua | `O(1)` | ~120 bytes | Smooth refill + controlled burst capacity |

*(Where `N` = entries in sorted set, `M` = expired entries evicted.)*

---

## 3. Key Commands & Request Flow

### Token Bucket (Atomic Lua + Redis `TIME`)
```lua
local t = redis.call("TIME")
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local state = redis.call("HMGET", KEYS[1], "tokens", "lastRefillMs")
-- Refill proportional to elapsed time, capped at capacity
-- Deduct 1 token if tokens >= 1; otherwise return retryAfterMs = ceil((1 - tokens) / refillPerMs)
```
Every algorithm returns HTTP-ready metadata:
- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `X-RateLimit-Reset`
- `Retry-After` (only when throttled)

---

## 4. Important Engineering Points & Pitfalls

1. **Non-Atomic `INCR` + `EXPIRE` Bug:** If an app server crashes *after* `INCR` creates a key and *before* `EXPIRE` runs, that user is permanently rate-limited until manual deletion. Wrapping both inside a **Lua script** (plus healing `pttl < 0`) eliminates this completely.
2. **Client Clock Skew:** Using `Date.now()` from different Node pods in Sliding Window or Token Bucket causes negative elapsed times or premature expirations if clocks drift by even 50ms. Calling **`redis.call("TIME")`** inside Lua uses a single authoritative clock.
3. **ZSET Member Collisions:** Two concurrent requests arriving in the same millisecond will overwrite each other in a `ZSET` if the member is just the timestamp (`1700000000123`). Appending a UUID (`nowMs:uuid`) guarantees every request is counted accurately.
4. **Polluting Sliding Logs with Rejected Requests:** Check `ZCARD < limit` *before* `ZADD` so blocked clients cannot keep themselves locked out forever or bloat the `ZSET`.
5. **Fixed Window Boundary Spike:** A limit of 100 req/min allows 100 requests at `00:59` and another 100 at `01:00` (200 in 2 seconds). Use Token Bucket or Sliding Window when strict smoothing matters.

---

## 5. Related Trade-offs & Production Tips

- **Which Algorithm to Choose?**
  - **Token Bucket** is the best general-purpose API gateway default (`O(1)` memory, handles bursts gracefully, smooth refill).
  - **Sliding Window Log** is ideal for strict low-volume security limits (e.g., 5 OTP attempts / 15 min) where `ZSET` cardinality stays tiny.
  - **Fixed Window** (or Sliding Window Counter) wins at ultra-high scale (millions of keys) where minimum RAM is paramount.
- **Fail-Open vs. Fail-Closed:** If Redis is momentarily unreachable, fail **open** for general API endpoints (availability > strict throttling) and fail **closed** for brute-force/auth endpoints.

---

## 6. How to Run & Expected Output

```bash
npm run demo:03
```

**Expected Verification Output:**
- **Fixed Window (5/1.5s):** 8-request burst -> 5 allowed, 3 throttled with `Retry-After`.
- **Sliding Window Log (4/1.0s):** 7-request burst -> 4 allowed, 3 throttled -> recovers cleanly after 1.05s.
- **Token Bucket (cap=5, 4 tokens/s):** 8-request burst -> 5 allowed, 3 throttled -> after 600ms (~2.4 tokens refilled), 2 requests succeed and the 3rd is throttled.
