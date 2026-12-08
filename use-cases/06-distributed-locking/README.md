# Use Case 06: Distributed Locking

## 1. Overview & Real-World Problem
When multiple stateless microservice instances process concurrent requests—such as booking the last concert seat, charging an invoice once, or running a singleton cron job—in-process mutexes only guard threads within a single container. Without distributed coordination, two pods reading `slots = 1` simultaneously will both decrement and double-book the resource.

Redis provides fast, TTL-bounded mutual exclusion via atomic **`SET ... NX PX`** combined with **Lua check-and-delete** scripts to guard critical sections safely across nodes.

---

## 2. Core Redis Concepts & Data Structures

| Concept | Redis Primitive / Script | Time Complexity | Purpose |
| :--- | :--- | :--- | :--- |
| Atomic acquire | `SET key token PX ttl NX` + `INCR fence` (Lua) | `O(1)` | Grants lease + monotonic fencing token only if unlocked |
| Safe release | Lua `GET == token ? DEL : 0` | `O(1)` | Prevents deleting another owner's lock after expiry |
| Heartbeat / renew | Lua `GET == token ? PEXPIRE : 0` | `O(1)` | Extends lease for legitimately long operations |
| Contention retry | Bounded jittered backoff | Client-side | Reduces thundering-herd polling against Redis |

---

## 3. Key Commands & Request Flow

```text
Worker A                                    Redis
   │                                          │
   ├─► EVAL ACQUIRE_LOCK_LUA (NX PX 2000) ───►│ SET 06-lock:slot:vip-1 <uuid-A> PX 2000 NX
   │◄── fencingToken = 1 ─────────────────────┤ INCR 06-lock:fence:slot:vip-1
   │                                          │
   │   [Critical Section + autoRenew every 1s]│
   │   EVAL EXTEND_LOCK_LUA (PEXPIRE 2000) ──►│ (Only if GET == <uuid-A>)
   │                                          │
   └─► EVAL RELEASE_LOCK_LUA ────────────────►│ if GET == <uuid-A> then DEL else 0
```

---

## 4. Important Engineering Points & Pitfalls

1. **Non-Atomic `GET` + `DEL` Bug:** If Worker A checks `GET lock == tokenA` in Node.js, pauses for a 3s GC stop-the-world, the lock expires, Worker B acquires it (`tokenB`), and then Worker A resumes and calls `DEL lock`—Worker A just deleted **Worker B's active lock**, causing mutual exclusion failure! Always execute check-and-delete inside an **atomic Lua script**.
2. **Missing Owner Token (`SET lock 1 NX PX`):** Without a unique random UUID per owner, any worker can release any lock.
3. **Lock Expiry During Slow Work / GC Pauses (Fencing Tokens):** Even with safe release, if Worker A stalls past the TTL and writes to a database after Worker B acquired the lock, **both** could mutate the DB. Attaching a monotonically increasing **fencing token** (`1, 2, 3...`) lets the storage layer reject writes carrying an older token (`token <= lastSeen`).
4. **Single-Instance Failover Caveat & Redlock Nuances:** In async primary-replica Redis setups, if the primary crashes before replicating the `SET NX` to its replica, the promoted replica lacks the lock—allowing a second client to acquire it. Use **Redlock** across `N` independent primaries (typically 5) for higher fault tolerance, or strongly consistent consensus stores (**etcd / ZooKeeper / PostgreSQL advisory locks**) when strict linearizability is mandatory.

---

## 5. Related Trade-offs & Production Tips

- **Redis Locks vs. Database Constraints / Optimistic Locking:** Never rely solely on a distributed lock where an atomic SQL conditional update (`UPDATE slots SET qty = qty - 1 WHERE id = $1 AND qty > 0`) or unique constraint already enforces correctness. Use Redis locks to serialize multi-step external API calls, deduplicate jobs, and reduce DB lock contention.
- **Persistence & Eviction:** Always run lock keys on `noeviction` instances—evicting a live lock key mid-flight silently breaks mutual exclusion.

---

## 6. How to Run & Expected Output

```bash
npm run demo:06
```

**Expected Verification Output:**
- Wrong-token `release` and `extend` both return `false`; owner `release` returns `true`.
- Short 350ms lock extended via heartbeat remains held past 430ms against contenders.
- 10 concurrent workers racing to book 1 remaining VIP slot serialize cleanly via `withLock`: **1 booked, 9 sold_out, 0 double-allocations**.
