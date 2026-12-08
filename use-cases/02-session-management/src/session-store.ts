import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { buildKey, USE_CASE_PREFIXES } from '../../../shared/keys.js';

export interface SessionData {
  sessionId: string;
  userId: string;
  role: string;
  device: string;
  ip: string;
  createdAt: string;
  lastActiveAt: string;
}

export interface CreateSessionInput {
  userId: string;
  role: string;
  device: string;
  ip: string;
  ttlSeconds?: number;
}

/**
 * Atomic Lua script for sliding-window session validation:
 * 1. Verifies the session hash still exists.
 * 2. Updates `lastActiveAt` and refreshes TTL on both the session hash and user index set.
 * 3. Returns flattened key-value array (same layout as HGETALL) or nil if expired/revoked.
 */
const TOUCH_SESSION_LUA = `
local sessKey = KEYS[1]
local indexPrefix = ARGV[1]
local nowIso = ARGV[2]
local ttlSeconds = tonumber(ARGV[3])

if redis.call("EXISTS", sessKey) == 0 then
  return nil
end

local userId = redis.call("HGET", sessKey, "userId")
redis.call("HSET", sessKey, "lastActiveAt", nowIso)
redis.call("EXPIRE", sessKey, ttlSeconds)

if userId then
  local userIndexKey = indexPrefix .. userId
  local currentIndexTtl = redis.call("TTL", userIndexKey)
  if currentIndexTtl < ttlSeconds then
    redis.call("EXPIRE", userIndexKey, ttlSeconds)
  end
end

return redis.call("HGETALL", sessKey)
`;

function parseHashArray(raw: string[] | null, sessionId: string): SessionData | null {
  if (!raw || raw.length === 0) return null;
  const map: Record<string, string> = {};
  for (let i = 0; i < raw.length; i += 2) {
    const k = raw[i];
    const v = raw[i + 1];
    if (k !== undefined && v !== undefined) {
      map[k] = v;
    }
  }
  if (!map['userId']) return null;
  return {
    sessionId,
    userId: map['userId'],
    role: map['role'] ?? 'user',
    device: map['device'] ?? 'unknown',
    ip: map['ip'] ?? '0.0.0.0',
    createdAt: map['createdAt'] ?? '',
    lastActiveAt: map['lastActiveAt'] ?? '',
  };
}

function parseHashRecord(record: Record<string, string>, sessionId: string): SessionData | null {
  if (!record['userId']) return null;
  return {
    sessionId,
    userId: record['userId'],
    role: record['role'] ?? 'user',
    device: record['device'] ?? 'unknown',
    ip: record['ip'] ?? '0.0.0.0',
    createdAt: record['createdAt'] ?? '',
    lastActiveAt: record['lastActiveAt'] ?? '',
  };
}

/**
 * Hash-backed Redis session store supporting:
 * - Sliding TTL expiration refreshed atomically on activity
 * - Multi-device session listing with lazy stale-index pruning
 * - Instant single-device and global ("logout everywhere") revocation
 */
export class RedisSessionStore {
  private readonly defaultTtlSeconds: number;

  constructor(
    private readonly redis: Redis,
    defaultTtlSeconds = 1800,
  ) {
    this.defaultTtlSeconds = defaultTtlSeconds;
  }

  private sessionKey(sessionId: string): string {
    return buildKey(USE_CASE_PREFIXES.session, 'sess', sessionId);
  }

  private userIndexPrefix(): string {
    return `${USE_CASE_PREFIXES.session}:user_sessions:`;
  }

  private userIndexKey(userId: string): string {
    return buildKey(USE_CASE_PREFIXES.session, 'user_sessions', userId);
  }

  /** Issues a new opaque cryptographic session ID and stores its attributes in a Redis Hash. */
  async createSession(input: CreateSessionInput): Promise<SessionData> {
    const sessionId = randomBytes(24).toString('hex');
    const ttl = input.ttlSeconds ?? this.defaultTtlSeconds;
    const now = new Date().toISOString();

    const session: SessionData = {
      sessionId,
      userId: input.userId,
      role: input.role,
      device: input.device,
      ip: input.ip,
      createdAt: now,
      lastActiveAt: now,
    };

    const sKey = this.sessionKey(sessionId);
    const uKey = this.userIndexKey(input.userId);

    const pipeline = this.redis.pipeline();
    pipeline.hset(sKey, {
      userId: session.userId,
      role: session.role,
      device: session.device,
      ip: session.ip,
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt,
    });
    pipeline.expire(sKey, ttl);
    pipeline.sadd(uKey, sessionId);
    // Keep the user index alive at least as long as its longest-lived active session.
    pipeline.expire(uKey, ttl, 'NX');
    pipeline.expire(uKey, ttl, 'GT');
    await pipeline.exec();

    return session;
  }

  /**
   * Validates a session and atomically slides its TTL forward.
   * Returns `null` if the session has expired or been revoked.
   */
  async validateAndTouch(sessionId: string, ttlSeconds?: number): Promise<SessionData | null> {
    const ttl = ttlSeconds ?? this.defaultTtlSeconds;
    const now = new Date().toISOString();
    const raw = (await this.redis.eval(
      TOUCH_SESSION_LUA,
      1,
      this.sessionKey(sessionId),
      this.userIndexPrefix(),
      now,
      String(ttl),
    )) as string[] | null;

    return parseHashArray(raw, sessionId);
  }

  /** Lists active sessions for a user and lazily prunes expired session IDs from the index Set. */
  async listUserSessions(userId: string): Promise<SessionData[]> {
    const uKey = this.userIndexKey(userId);
    const sessionIds = await this.redis.smembers(uKey);
    if (sessionIds.length === 0) return [];

    const readPipeline = this.redis.pipeline();
    for (const sid of sessionIds) {
      readPipeline.hgetall(this.sessionKey(sid));
    }
    const results = await readPipeline.exec();

    const active: SessionData[] = [];
    const expiredIds: string[] = [];

    sessionIds.forEach((sid, idx) => {
      const entry = results?.[idx];
      const err = entry?.[0];
      const record = entry?.[1] as Record<string, string> | undefined;
      if (err || !record) {
        expiredIds.push(sid);
        return;
      }
      const parsed = parseHashRecord(record, sid);
      if (parsed) {
        active.push(parsed);
      } else {
        expiredIds.push(sid);
      }
    });

    if (expiredIds.length > 0) {
      await this.redis.srem(uKey, ...expiredIds);
    }

    return active;
  }

  /** Revokes a single device session immediately. */
  async revokeSession(sessionId: string): Promise<boolean> {
    const sKey = this.sessionKey(sessionId);
    const userId = await this.redis.hget(sKey, 'userId');
    const pipeline = this.redis.pipeline();
    pipeline.unlink(sKey);
    if (userId) {
      pipeline.srem(this.userIndexKey(userId), sessionId);
    }
    const res = await pipeline.exec();
    const unlinkedCount = Number(res?.[0]?.[1] ?? 0);
    return unlinkedCount > 0;
  }

  /** Global "Log out of all devices": deletes every session hash and index for the user. */
  async revokeAllUserSessions(userId: string): Promise<number> {
    const uKey = this.userIndexKey(userId);
    const sessionIds = await this.redis.smembers(uKey);

    const pipeline = this.redis.pipeline();
    for (const sid of sessionIds) {
      pipeline.unlink(this.sessionKey(sid));
    }
    pipeline.unlink(uKey);
    await pipeline.exec();

    return sessionIds.length;
  }

  async getSessionTtl(sessionId: string): Promise<number> {
    return this.redis.ttl(this.sessionKey(sessionId));
  }
}
