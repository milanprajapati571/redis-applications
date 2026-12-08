# Use Case 04: Real-Time Leaderboards

## 1. Overview & Real-World Problem
Computing dynamic player rankings (`ORDER BY score DESC LIMIT 10` or "what is my global rank?") in SQL requires full index scans or `COUNT(*) WHERE score > my_score` on every lookup—degrading linearly (`O(N)`) as player counts hit millions and locking hot rows during rapid score updates.

Redis **Sorted Sets (`ZSET`)** combine a skip list and a hash table under the hood, maintaining sorted order continuously on every insert/update so Top-K queries, rank lookups, and nearby-player slices execute in logarithmic/sub-millisecond time.

---

## 2. Core Redis Concepts & Data Structures

| Operation | Redis Command | Time Complexity | Notes |
| :--- | :--- | :--- | :--- |
| Add / update score | `ZADD` | `O(log N)` | Updates skip list position and hash map score |
| Atomic score increment | `ZSCORE` + `ZADD` (Lua) / `ZINCRBY` | `O(log N)` | Lua preserves custom tie-break encoding |
| Top-K leaderboard | `ZREVRANGE key 0 K-1 WITHSCORES` | `O(log N + K)` | Descending order without sorting on read |
| Player rank lookup | `ZREVRANK key player` | `O(log N)` | 0-based descending rank |
| Nearby competitors | `ZREVRANK` + `ZREVRANGE` | `O(log N + M)` | Fetches `[rank - r, rank + r]` slice |

---

## 3. Key Commands & Request Flow

### Deterministic Tie-Breaking Encoding
By default, Redis breaks equal ZSET scores lexicographically by member name (`"alice"` beats `"bob"` even if `"bob"` scored 3 hours earlier). To ensure **earlier achievers rank higher**:
```text
encodedScore = primaryScore * 10_000_000_000 + (9_999_999_999 - offsetMs)
```
Because both JavaScript numbers and Redis ZSET scores use IEEE 754 64-bit floats (exact integers up to $2^{53} - 1 \approx 9 \times 10^{15}$), integer scores up to `900,719` remain 100% exact alongside millisecond timestamps across an ~115-day season window.

### Atomic Increment via Lua
```lua
local currentEncoded = redis.call("ZSCORE", KEYS[1], ARGV[1])
local currentPrimary = currentEncoded and math.floor(tonumber(currentEncoded) / tieScale) or 0
local newPrimary = math.max(0, currentPrimary + delta)
local newEncoded = newPrimary * tieScale + (maxOffset - offsetMs)
redis.call("ZADD", KEYS[1], newEncoded, ARGV[1])
```

---

## 4. Important Engineering Points & Pitfalls

1. **IEEE 754 Precision Loss:** Never pack arbitrarily large numbers beyond $2^{53} - 1$ into a ZSET score, or Redis will silently round the least-significant bits and break tie-breaking. Keep `primaryScore * TIE_SCALE + tieOffset <= 9_007_199_254_740_991`.
2. **Naive `ZINCRBY` With Encoded Scores:** Calling plain `ZINCRBY` on an encoded score corrupts the timestamp suffix unless wrapped in Lua to decode, add `delta`, and re-encode with the new timestamp.
3. **Lexicographical Ordering Pitfall:** If tie-breaking doesn't need timestamps, you can instead pad scores or use `ZREVRANGE` knowing Redis sorts equal scores reverse-lexicographically (`"z"` before `"a"`).
4. **Pagination Drift:** Between page 1 and page 2 requests on a live board, ranks can shift. Include the target `playerId` and fetch a small buffer (`+/- 1` entry) if seamless UI scrolling is needed.

---

## 5. Related Trade-offs & Production Tips

- **Memory Sizing:** Each ZSET entry uses ~64–96 bytes (member string + skip list node + dict entry). A 1M-player leaderboard fits comfortably in ~80–100 MB RAM.
- **Partitioned / Bucketed Boards:** For 50M+ players where `O(log N)` across one mega-key becomes a single-shard bottleneck, shard into regional/daily leaderboards or use score-bucket histograms for approximate global percentiles.
- **Persistence:** Treat Redis as the live serving layer and asynchronously sync milestone snapshots to PostgreSQL/S3 for historical audits.

---

## 6. How to Run & Expected Output

```bash
npm run demo:04
```

**Expected Verification Output:**
- Seeds 6 players with `bob` and `carol` tied at `1500` (`bob` achieved 3s earlier).
- Asserts `bob` ranks `#2` ahead of `carol` `#3`.
- Increments `dave` (`1200 -> 2150`) and asserts `dave` jumps to `#1`.
- Queries `getNearbyCompetitors('carol', 1)` and returns `bob`, `carol`, `eve`.
