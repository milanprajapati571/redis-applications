# Use Case 02: Session Management

## 1. Overview & Real-World Problem
Every authenticated API request needs to verify session validity, check roles/permissions, and update activity timestamps. Storing sessions in a relational database turns every read request into an expensive primary-DB `SELECT` + `UPDATE` write. Storing everything in stateless JWTs solves DB reads, **but sacrifices instant revocation**: once issued, a compromised JWT remains valid until expiry unless you maintain a server-side denylist (which brings state back anyway).

Redis **Hash-backed sessions** deliver sub-millisecond lookups, native TTL auto-expiration, sliding-window renewal, multi-device visibility, and instant single-click or global logout.

---

## 2. Core Redis Concepts & Data Structures

| Concept / Feature | Redis Data Structure | Time Complexity | Role |
| :--- | :--- | :--- | :--- |
| Session record | `HASH` (`02-session:sess:<sid>`) | `HSET` `O(1)`/field, `HGETALL` `O(N)` (`N` = 6 fields) | Stores `userId`, `role`, `device`, `ip`, timestamps |
| User device index | `SET` (`02-session:user_sessions:<uid>`) | `SADD`/`SREM` `O(1)`, `SMEMBERS` `O(M)` | Tracks all active `sessionId`s per user |
| Sliding expiry | `EXPIRE` inside Lua | `O(1)` | Resets TTL atomically on user activity |
| Instant revocation | `UNLINK` + `SREM` | `O(1)` | Immediately invalidates token(s) across all app servers |

---

## 3. Key Commands & Request Flow

### Session Creation (Pipelined)
```text
HSET   02-session:sess:<48-hex-sid> userId usr-42 role admin device ... lastActiveAt ...
EXPIRE 02-session:sess:<48-hex-sid> 1800
SADD   02-session:user_sessions:usr-42 <48-hex-sid>
EXPIRE 02-session:user_sessions:usr-42 1800
```

### Atomic Sliding Expiration (Lua)
```lua
if redis.call("EXISTS", KEYS[1]) == 0 then
  return nil
end
local userId = redis.call("HGET", KEYS[1], "userId")
redis.call("HSET", KEYS[1], "lastActiveAt", ARGV[2])
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
-- Also keep user's session-index Set alive at least as long as this active session
if userId then
  local idx = ARGV[1] .. userId
  if redis.call("TTL", idx) < tonumber(ARGV[3]) then
    redis.call("EXPIRE", idx, tonumber(ARGV[3]))
  end
end
return redis.call("HGETALL", KEYS[1])
```

---

## 4. Important Engineering Points & Pitfalls

1. **Stale IDs in Secondary Indexes:** Redis TTLs apply only to top-level keys, not individual elements inside a `SET`. When `02-session:sess:<sid>` expires naturally, `<sid>` still sits inside `user_sessions:<userId>`. `listUserSessions()` checks each hash and **lazily prunes (`SREM`)** expired IDs so the index stays clean.
2. **Non-Atomic Check-Then-Touch Race:** Running `HGETALL` followed by `EXPIRE` from Node.js can fail if the session is revoked or expires in between, accidentally recreating a half-empty hash on `HSET`. Running the check, `HSET`, and `EXPIRE` inside one **Lua script** guarantees atomicity.
3. **Predictable Session IDs:** Never use incremental IDs or raw `userId` as the session key. Generate at least 192 bits of cryptographic entropy (`crypto.randomBytes(24)`).
4. **Index Key Expiry Prematurely Evicting Active Sessions:** If `user_sessions:<userId>` had a shorter TTL than the newest device session, the user's device list would disappear. Extending the index TTL whenever a session is created or touched prevents this.

---

## 5. Related Trade-offs & Production Tips

- **Redis Sessions vs. Stateless JWTs:** Use Redis sessions (or short-lived 5m JWT + Redis-backed refresh token) whenever you need instant account lockouts, "log out all devices," role changes taking effect immediately, or per-device session auditing.
- **Persistence & Eviction:** Always run session stores with **`noeviction`** (or isolated from volatile caches) and **AOF (`appendfsync everysec`)** so an unexpected restart or cache spike does not silently log out every user in production.
- **Memory Footprint:** ~300–500 bytes per session hash. 1 million concurrent active sessions consumes ~400–500 MB RAM.

---

## 6. How to Run & Expected Output

```bash
npm run demo:02
```

**Expected Verification Output:**
- Creates `web` and `mobile` sessions under `usr-42` (`2` active devices).
- Waits ~2.2s, touches `web`, and proves TTL slides upward back toward 5s.
- Revokes `mobile` immediately (`validateAndTouch` returns `null`) while `web` stays valid.
- Creates a 1s temporary CLI session, lets it expire, and verifies `listUserSessions` lazily prunes it.
- Executes global logout (`revokeAllUserSessions`) and verifies zero active sessions remain.
