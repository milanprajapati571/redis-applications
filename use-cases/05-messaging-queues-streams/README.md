# Use Case 05: Messaging, Queues & Streams

## 1. Overview & Real-World Problem
Distributed services constantly decouple producers from consumers for real-time notifications, background job queues, and durable event pipelines. Relational databases make poor queues (`SELECT ... FOR UPDATE SKIP LOCKED` creates index bloat, vacuum pressure, and polling overhead).

Redis offers **three distinct messaging primitives**, each suited to a different durability and fan-out model:
1. **Pub/Sub:** Ephemeral real-time broadcast (chat, live dashboard updates).
2. **Lists (`LPUSH` + `BLMOVE`):** Simple FIFO work queues with an in-flight backup list.
3. **Streams (`XADD` + `XGROUP` + `XREADGROUP`):** Persistent, replayable append-only logs with consumer groups and pending-entry crash recovery.

---

## 2. Core Redis Concepts & Data Structures

| Primitive | Data Structure | Key Commands | Time Complexity | Delivery Guarantee |
| :--- | :--- | :--- | :--- | :--- |
| **Pub/Sub** | Channel routing table | `PUBLISH`, `SUBSCRIBE` | `O(N+M)` (`N`=subs, `M`=patterns) | At-most-once (ephemeral) |
| **List Queue** | Quicklist | `LPUSH`, `BLMOVE`, `LREM` | `O(1)` push/pop | At-least-once (with `processing` list) |
| **Streams** | Radix Tree + Listpacks | `XADD`, `XREADGROUP`, `XACK`, `XPENDING`, `XAUTOCLAIM` | `O(log N)` / `O(1)` append | At-least-once + replayable history |

---

## 3. Key Commands & Request Flow

### Streams Consumer Group + Crash Recovery
```text
Producer ──► XADD 05-messaging:stream:orders MAXLEN ~ 1000 * orderId ord-101
                 │
                 ▼
         XREADGROUP GROUP order-processors consumer-A COUNT 2 STREAMS ... >
                 ├─ Message 1 processed ──► XACK (removed from PEL)
                 └─ Consumer-A crashes on Message 2 (stays in PEL!)
                 │
                 ▼
         XPENDING 05-messaging:stream:orders order-processors  ──► shows count=1
                 │
                 ▼
         XAUTOCLAIM ... consumer-B 80 0-0  ──► transfers idle entry to consumer-B
                 │
                 ▼
         Consumer-B processes & calls XACK ──► XPENDING count=0
```

---

## 4. Important Engineering Points & Pitfalls

1. **Pub/Sub Message Loss:** Pub/Sub holds **zero state**. If a subscriber restarts for 200ms, every `PUBLISH` during that window is permanently lost. Never use Pub/Sub for billing, emails, or workflows requiring delivery guarantees.
2. **Dedicated Connections for Blocking/Subscriber Mode:** Once a socket executes `SUBSCRIBE`, it can only run Pub/Sub commands; similarly, `BLMOVE` or `XREADGROUP BLOCK` stalls the connection until timeout or arrival. Always create **separate `ioredis` connections** for subscribers and blocking workers.
3. **`BRPOP` vs. `BLMOVE`:** Plain `BRPOP` removes the item immediately—if the Node worker crashes mid-job, the job vanishes. `BLMOVE queue processing RIGHT LEFT` atomically pops and records the job in `processing` until `LREM`.
4. **Unbounded Stream Growth:** Streams persist entries until explicitly trimmed. Always pass `MAXLEN ~ <cap>` (approximate trimming) on `XADD` to prevent OOM.
5. **Forgetting `XACK` (PEL Memory Leak):** Unacknowledged entries remain in the group's Pending Entries List (`XPENDING`) indefinitely. Implement `XAUTOCLAIM` recovery + dead-letter limits (checking delivery count via `XPENDING` detail) for poison pills.

---

## 5. Related Trade-offs & Production Tips

- **Redis Streams vs. Apache Kafka:**
  - Choose **Redis Streams** for sub-millisecond latency, modest retention (minutes–days fitting in RAM), and operational simplicity when Redis is already in your stack.
  - Choose **Kafka** for multi-terabyte disk retention, strict multi-week event replay, massive partition fan-out, and stream-processing ecosystems (Flink/Kafka Connect).
- **Persistence:** For Streams/Queues, enable `AOF` (`appendfsync everysec`) and `noeviction` so queued jobs survive container restarts.

---

## 6. How to Run & Expected Output

```bash
npm run demo:05
```

**Expected Verification Output:**
- **(a) Pub/Sub:** Live subscriber receives all 3 events; late subscriber misses `evt-1` and receives `evt-2` & `evt-3`.
- **(b) List Queue:** Recovers simulated crashed `job-1` from `processing` list and completes `job-1 -> job-2 -> job-3` with empty queues afterward.
- **(c) Streams:** `consumer-A` acks `ord-101` and crashes on `ord-102`; `XPENDING` reports 1 pending item; `consumer-B` reclaims `ord-102` via `XAUTOCLAIM` and `XACK`s it, dropping `XPENDING` to `0`.
