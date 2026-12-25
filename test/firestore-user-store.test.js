import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AuthService } from '../src/auth.js';
import { FirestoreUserStore } from '../src/firestore.js';
import { createFakeFirestore } from '../test-helpers/fake-firestore.js';

const quietLogger = { log() {}, error() {}, warn() {} };

function makeStack(fake, nowRef, sessionTtlMs = 60000) {
  const store = new FirestoreUserStore({ firestore: fake, logger: quietLogger, now: () => nowRef.value });
  const service = new AuthService({
    store,
    logger: quietLogger,
    now: () => nowRef.value,
    sessionTtlMs,
  });
  return { store, service };
}

test('FirestoreUserStore persists users and sessions with hashed password and token values', async () => {
  const fake = createFakeFirestore();
  const nowRef = { value: Date.now() };
  const { store, service } = makeStack(fake, nowRef);
  await service.init();

  const seeded = await service.seedUser({ email: ' User@Example.COM ', password: 'test-password-1' });
  assert.equal(seeded.created, true);
  assert.equal(seeded.user.id, 'user@example.com');
  assert.equal(seeded.user.email, 'user@example.com');

  const userDocs = fake.dump('zlambda_auth_users');
  assert.equal(userDocs.length, 1);
  assert.equal(userDocs[0].id, 'user@example.com');
  assert.equal(userDocs[0].fields.id, 'user@example.com');
  assert.equal(userDocs[0].fields.email, 'user@example.com');
  assert.match(userDocs[0].fields.passwordHash, /^scrypt\$16384\$8\$1\$/);
  assert.equal(JSON.stringify(userDocs).includes('test-password-1'), false);
  assert.ok(!Number.isNaN(Date.parse(userDocs[0].fields.createdAt)));

  const again = await service.seedUser({ email: 'user@example.com', password: 'other-password-2' });
  assert.equal(again.created, false);
  assert.equal(again.user.id, 'user@example.com');
  assert.equal(fake.dump('zlambda_auth_users').length, 1);

  const login = await service.login('user@example.com', 'test-password-1', { ip: '198.51.100.1' });
  assert.equal(login.user.email, 'user@example.com');
  await assert.rejects(
    () => service.login('user@example.com', 'other-password-2', { ip: '198.51.100.2' }),
    (err) => err.statusCode === 401 && err.code === 'invalid_credentials',
  );

  const sessionDocs = fake.dump('zlambda_auth_sessions');
  assert.equal(sessionDocs.length, 1);
  const tokenHash = crypto.createHash('sha256').update(login.token).digest('hex');
  assert.equal(sessionDocs[0].id, tokenHash);
  assert.equal(sessionDocs[0].fields.tokenHash, tokenHash);
  assert.equal(sessionDocs[0].fields.userId, 'user@example.com');
  assert.equal(sessionDocs[0].fields.email, 'user@example.com');
  assert.equal(Number(sessionDocs[0].fields.expiresAt), login.expiresAt);
  assert.equal(JSON.stringify(sessionDocs).includes(login.token), false);

  // A fresh store/service instance sharing the same Firestore backend sees the user and session.
  const { store: store2, service: service2 } = makeStack(fake, nowRef);
  await service2.init();
  assert.deepEqual(await service2.authenticateSession(login.token), {
    id: 'user@example.com',
    email: 'user@example.com',
  });
  assert.deepEqual(await store2.findUserById('user@example.com'), {
    id: 'user@example.com',
    email: 'user@example.com',
  });
  assert.equal(await store2.findUserById('missing@example.com'), null);
  assert.equal(await store2.findUserByEmail('missing@example.com'), null);

  await assert.rejects(
    () => store2.createUser({ email: 'user@example.com', passwordHash: 'hash' }),
    (err) => err.code === '23505',
  );

  await service2.logout(login.token);
  assert.equal(fake.dump('zlambda_auth_sessions').length, 0);
  assert.equal(await service2.authenticateSession(login.token), null);
  await service2.logout('unknown-token-value-that-is-long-enough');
});

test('FirestoreUserStore expires sessions lazily and via deleteExpiredSessions', async () => {
  const fake = createFakeFirestore();
  const nowRef = { value: Date.now() };
  const { store, service } = makeStack(fake, nowRef, 1000);
  await service.seedUser({ email: 'user@example.com', password: 'test-password-1' });
  const login1 = await service.login('user@example.com', 'test-password-1', { ip: '198.51.100.10' });
  const login2 = await service.login('user@example.com', 'test-password-1', { ip: '198.51.100.11' });
  assert.equal(fake.dump('zlambda_auth_sessions').length, 2);

  nowRef.value += 5000;
  assert.equal(await service.authenticateSession(login1.token), null);
  assert.equal(fake.dump('zlambda_auth_sessions').length, 1);

  const removed = await store.deleteExpiredSessions();
  assert.equal(removed, 1);
  assert.equal(fake.dump('zlambda_auth_sessions').length, 0);
  assert.equal(await service.authenticateSession(login2.token), null);

  // Fresh session with expiry in the future survives and same tokenHash replaces the document.
  nowRef.value = Date.now() + 100000;
  const active = await service.login('user@example.com', 'test-password-1', { ip: '198.51.100.12' });
  assert.ok(await service.authenticateSession(active.token));
  assert.equal(await store.deleteExpiredSessions(), 0);
});

test('FirestoreUserStore serializes concurrent logins without losing sessions', async () => {
  const fake = createFakeFirestore();
  const nowRef = { value: Date.now() };
  const { service } = makeStack(fake, nowRef);
  await service.init();
  await service.seedUser({ email: 'user@example.com', password: 'test-password-1' });

  const logins = await Promise.all(
    Array.from({ length: 5 }, (_, i) => service.login('user@example.com', 'test-password-1', {
      ip: `198.51.100.${30 + i}`,
    })),
  );
  assert.equal(new Set(logins.map((l) => l.token)).size, 5);
  assert.equal(fake.dump('zlambda_auth_sessions').length, 5);

  const { service: reloaded } = makeStack(fake, nowRef);
  await reloaded.init();
  for (const login of logins) {
    assert.deepEqual(await reloaded.authenticateSession(login.token), {
      id: 'user@example.com',
      email: 'user@example.com',
    });
  }
  await Promise.all([reloaded.logout(logins[0].token), reloaded.logout(logins[2].token)]);
  assert.equal(fake.dump('zlambda_auth_sessions').length, 3);
  assert.equal(await reloaded.authenticateSession(logins[0].token), null);
  assert.ok(await reloaded.authenticateSession(logins[1].token));
  assert.equal(await reloaded.authenticateSession(logins[2].token), null);
  assert.ok(await reloaded.authenticateSession(logins[3].token));
});
