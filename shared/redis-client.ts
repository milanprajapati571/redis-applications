import { Redis, type RedisOptions } from 'ioredis';
import { config } from './config.js';
import { logger } from './logger.js';
import type { UseCasePrefix } from './keys.js';

const activeClients = new Set<Redis>();
let shutdownHookRegistered = false;

function registerShutdownHooks(): void {
  if (shutdownHookRegistered) return;
  shutdownHookRegistered = true;

  const handleSignal = async (signal: string) => {
    logger.warn('redis-client', `Received ${signal}; closing ${activeClients.size} Redis connection(s)...`);
    await closeAllClients();
    process.exit(0);
  };

  process.once('SIGINT', () => void handleSignal('SIGINT'));
  process.once('SIGTERM', () => void handleSignal('SIGTERM'));
}

/**
 * Creates a named `ioredis` client with exponential backoff, lifecycle logging,
 * and automatic registration for graceful shutdown.
 *
 * Use separate dedicated clients for Pub/Sub subscribers and blocking commands
 * (`BLMOVE`, `XREADGROUP BLOCK`) so standard command pipelines are never stalled.
 */
export function createRedisClient(name: string, overrides: Partial<RedisOptions> = {}): Redis {
  registerShutdownHooks();

  const client = new Redis({
    host: config.redis.host,
    port: config.redis.port,
    password: config.redis.password,
    db: config.redis.db,
    connectionName: name,
    enableReadyCheck: true,
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
      if (times > 10) {
        logger.error('redis-client', `[${name}] Exhausted Redis reconnection attempts (${times})`);
        return null;
      }
      return Math.min(times * 150, 2000);
    },
    ...overrides,
  });

  client.on('ready', () => {
    logger.debug('redis-client', `[${name}] connected & ready (${config.redis.host}:${config.redis.port})`);
  });

  client.on('error', (err) => {
    logger.error('redis-client', `[${name}] error`, err);
  });

  client.on('close', () => {
    logger.debug('redis-client', `[${name}] connection closed`);
  });

  activeClients.add(client);
  return client;
}

/** Verifies connectivity via `PING` before executing a use-case demo. */
export async function ensureRedisReady(client: Redis): Promise<void> {
  const pong = await client.ping();
  if (pong !== 'PONG') {
    throw new Error(`Unexpected PING response from Redis: ${pong}`);
  }
}

/**
 * Safely deletes all keys matching `<prefix>:*` using non-blocking `SCAN` + `UNLINK`.
 * Never uses `KEYS *` or `FLUSHALL` so production patterns are respected.
 */
export async function cleanupPrefix(client: Redis, prefix: UseCasePrefix): Promise<number> {
  const pattern = `${prefix}:*`;
  let cursor = '0';
  let deleted = 0;

  do {
    const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
    cursor = nextCursor;
    if (keys.length > 0) {
      deleted += await client.unlink(...keys);
    }
  } while (cursor !== '0');

  return deleted;
}

/** Gracefully closes all tracked Redis clients via `QUIT`, falling back to `disconnect()`. */
export async function closeAllClients(): Promise<void> {
  const clients = Array.from(activeClients);
  activeClients.clear();

  await Promise.all(
    clients.map(async (client) => {
      try {
        if (client.status === 'end') return;
        await Promise.race([
          client.quit(),
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
      } catch {
        // Ignore quit errors on already-closing sockets.
      } finally {
        client.disconnect();
      }
    }),
  );
}
