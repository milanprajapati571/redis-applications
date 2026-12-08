import { pathToFileURL } from 'node:url';
import { assertEqual, assertTrue, runVerification } from '../../../shared/assert.js';
import { USE_CASE_PREFIXES } from '../../../shared/keys.js';
import { logger, sleep } from '../../../shared/logger.js';
import {
  cleanupPrefix,
  closeAllClients,
  createRedisClient,
  ensureRedisReady,
} from '../../../shared/redis-client.js';
import { RedisSessionStore } from './session-store.js';

export async function runSessionManagementDemo(): Promise<void> {
  const redis = createRedisClient('02-session');
  await ensureRedisReady(redis);
  await cleanupPrefix(redis, USE_CASE_PREFIXES.session);

  logger.section('Use Case 02: Session Management (Hashes, Sliding TTL, Multi-Device & Revocation)');

  const store = new RedisSessionStore(redis, 5);
  const userId = 'usr-42';

  // 1. Create multi-device sessions
  const webSession = await store.createSession({
    userId,
    role: 'admin',
    device: 'Chrome / Windows',
    ip: '203.0.113.10',
  });
  const mobileSession = await store.createSession({
    userId,
    role: 'admin',
    device: 'iOS App 4.2',
    ip: '198.51.100.22',
  });

  logger.info('02-session', `Created web (${webSession.sessionId.slice(0, 8)}...) and mobile (${mobileSession.sessionId.slice(0, 8)}...) sessions`);

  // 2. Verify multi-device listing
  const devicesBefore = await store.listUserSessions(userId);
  assertEqual(devicesBefore.length, 2, 'user has 2 active sessions');

  // 3. Sliding expiration: wait 2.2s, touch web session, verify TTL resets back near 5s
  await sleep(2200);
  const ttlBeforeTouch = await store.getSessionTtl(webSession.sessionId);
  const touched = await store.validateAndTouch(webSession.sessionId);
  const ttlAfterTouch = await store.getSessionTtl(webSession.sessionId);

  logger.info('02-session', `Web session sliding TTL: beforeTouch=${ttlBeforeTouch}s -> afterTouch=${ttlAfterTouch}s`);
  assertTrue(touched !== null, 'web session remains valid on touch');
  assertTrue(ttlAfterTouch > ttlBeforeTouch, 'sliding TTL must increase after activity');
  assertTrue(
    touched.lastActiveAt >= webSession.lastActiveAt,
    'lastActiveAt timestamp updated on touch',
  );

  // 4. Single-device logout
  const revokedMobile = await store.revokeSession(mobileSession.sessionId);
  assertTrue(revokedMobile, 'mobile session revoked');
  assertEqual(await store.validateAndTouch(mobileSession.sessionId), null, 'revoked mobile session is rejected');
  assertTrue((await store.validateAndTouch(webSession.sessionId)) !== null, 'web session stays active');

  const devicesAfterSingleLogout = await store.listUserSessions(userId);
  assertEqual(devicesAfterSingleLogout.length, 1, '1 device remains after single logout');

  // 5. Lazy pruning of naturally expired session + global logout
  const shortSession = await store.createSession({
    userId,
    role: 'admin',
    device: 'Temporary CLI',
    ip: '127.0.0.1',
    ttlSeconds: 1,
  });
  assertEqual((await store.listUserSessions(userId)).length, 2, 'temporary CLI session added');
  await sleep(1250);
  // Touch web session again so it doesn't expire while CLI expires
  await store.validateAndTouch(webSession.sessionId);

  const afterNaturalExpiry = await store.listUserSessions(userId);
  assertEqual(afterNaturalExpiry.length, 1, 'expired CLI session lazily pruned from user index');
  assertEqual(await store.validateAndTouch(shortSession.sessionId), null, 'expired CLI session returns null');

  // 6. Global logout ("log out all devices")
  const revokedCount = await store.revokeAllUserSessions(userId);
  logger.info('02-session', `Global logout revoked ${revokedCount} remaining session(s)`);
  assertEqual(await store.validateAndTouch(webSession.sessionId), null, 'web session invalidated immediately');
  assertEqual((await store.listUserSessions(userId)).length, 0, 'zero active sessions remain');

  await cleanupPrefix(redis, USE_CASE_PREFIXES.session);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerification('02-session-management', runSessionManagementDemo)
    .catch((err) => {
      logger.error('02-session-management', 'Demo failed', err);
      process.exitCode = 1;
    })
    .finally(() => closeAllClients());
}
