import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AppError } from '../src/errors.js';
import {
  AuthService,
  MemoryUserStore,
  PostgresUserStore,
  hashPassword,
  verifyPassword,
  normalizeEmail,
  validatePassword,
} from '../src/auth.js';

const quietLogger = { log() {}, error() {}, warn() {} };

function assertAppError(status, code) {
  return (err) => {
    assert.ok(err instanceof AppError, `expected AppError, got ${err}`);
    assert.equal(err.statusCode, status);
    if (code !== undefined) assert.equal(err.code, code);
    return true;
  };
}

function makeService({ store = new MemoryUserStore(), nowRef = { value: Date.now() }, ...options } = {}) {
  const service = new AuthService({
    store,
    logger: options.logger || quietLogger,
    now: () => nowRef.value,
    ...options,
  });
  return { service, store, nowRef };
}

test('scrypt password hashing round-trips and rejects wrong passwords', async () => {
  const hash1 = await hashPassword('test-password-1');
  const hash2 = await hashPassword('test-password-1');
  assert.match(hash1, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.notEqual(hash1, hash2);
  const parts = hash1.split('$');
  assert.equal(Buffer.from(parts[4], 'base64url').length, 16);
  assert.equal(Buffer.from(parts[5], 'base64url').length, 64);

  assert.equal(await verifyPassword('test-password-1', hash1), true);
  assert.equal(await verifyPassword('test-password-1', hash2), true);
  assert.equal(await verifyPassword('Zed10DaS', hash1), false);
  assert.equal(await verifyPassword('', hash1), false);
  assert.equal(await verifyPassword('test-password-1', `${hash1.slice(0, -2)}zz`), false);
  assert.equal(await verifyPassword('test-password-1', 'not-a-hash'), false);
  assert.equal(await verifyPassword('test-password-1', 'scrypt$16384$8$1$bad'), false);
  assert.equal(await verifyPassword('test-password-1', 'scrypt$1$8$1$AAAA$AAAA'), false);
  assert.equal(await verifyPassword('test-password-1', 'bcrypt$16384$8$1$AAAA$AAAA'), false);
  assert.equal(await verifyPassword(null, hash1), false);
  assert.equal(await verifyPassword('test-password-1', null), false);
  await assert.rejects(() => hashPassword(123), TypeError);
});

test('normalizeEmail and validatePassword enforce documented rules', () => {
  assert.equal(normalizeEmail('  ZorionTen@Example.COM '), 'zorionten@example.com');
  assert.equal(normalizeEmail('a+b@c.co'), 'a+b@c.co');
  for (const bad of ['', '   ', 'no-at', 'a@b', 'a b@c.com', '@example.com', 'a@.com', 123, null, undefined]) {
    assert.throws(() => normalizeEmail(bad), assertAppError(400, 'invalid_email'), JSON.stringify(bad));
  }
  assert.throws(() => normalizeEmail(`${'a'.repeat(250)}@example.com`), assertAppError(400, 'invalid_email'));

  assert.equal(validatePassword('test-password-1'), 'test-password-1');
  assert.equal(validatePassword('x'.repeat(8)), 'x'.repeat(8));
  assert.equal(validatePassword('x'.repeat(256)), 'x'.repeat(256));
  for (const bad of ['', 'short', 'x'.repeat(7), 'x'.repeat(257), 12345678, null, undefined]) {
    assert.throws(() => validatePassword(bad), assertAppError(400, 'invalid_password'), JSON.stringify(bad));
  }
});

test('AuthService.seedUser creates once and never overwrites an existing password', async () => {
  const logs = [];
  const logger = { log: (m) => logs.push(m), error: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const store = new MemoryUserStore();
  const { service } = makeService({ store, logger });
  await service.init();

  const first = await service.seedUser({ email: '  Admin@Example.com ', password: 'first-password-123' });
  assert.equal(first.created, true);
  assert.equal(first.user.email, 'admin@example.com');
  assert.equal(typeof first.user.id, 'string');
  assert.equal(JSON.stringify(first).includes('first-password-123'), false);
  assert.ok(logs.some((line) => line.includes('[auth] Seeded user admin@example.com')));
  assert.equal(logs.join('\n').includes('first-password-123'), false);

  const second = await service.seedUser({ email: 'admin@example.com', password: 'second-password-456' });
  assert.equal(second.created, false);
  assert.equal(second.user.id, first.user.id);
  assert.equal(second.user.email, 'admin@example.com');

  // Original password still works; the attempted overwrite does not.
  const { service: svc2 } = makeService({ store });
  const ok = await svc2.login('admin@example.com', 'first-password-123', { ip: '198.51.100.1' });
  assert.equal(ok.user.email, 'admin@example.com');
  await assert.rejects(
    () => svc2.login('admin@example.com', 'second-password-456', { ip: '198.51.100.2' }),
    assertAppError(401, 'invalid_credentials'),
  );

  await assert.rejects(
    () => service.seedUser({ email: 'not-an-email', password: 'first-password-123' }),
    assertAppError(400, 'invalid_email'),
  );
  await assert.rejects(
    () => service.seedUser({ email: 'other@example.com', password: 'short' }),
    assertAppError(400, 'invalid_password'),
  );

  // Concurrent seeding with the same email reports one creation and one existing.
  const results = await Promise.all([
    service.seedUser({ email: 'race@example.com', password: 'password-race-1' }),
    service.seedUser({ email: 'race@example.com', password: 'password-race-2' }),
  ]);
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(results.filter((r) => !r.created).length, 1);
});

test('login, session authentication and logout', async () => {
  const nowRef = { value: Date.now() };
  const { service, store } = makeService({ nowRef, sessionTtlMs: 60 * 1000 });
  await service.seedUser({ email: 'user@example.com', password: 'correct-password' });

  const login = await service.login(' USER@example.com ', 'correct-password', { ip: '203.0.113.1' });
  assert.equal(login.user.email, 'user@example.com');
  assert.equal(typeof login.token, 'string');
  assert.ok(login.token.length >= 40);
  assert.ok(login.token.length <= 200);
  assert.equal(login.expiresAt, nowRef.value + 60 * 1000);
  assert.equal(JSON.stringify(login).includes('correct-password'), false);
  assert.equal(store.sessions.size, 1);

  // Token hash, not raw token, is stored.
  const stored = [...store.sessions.values()][0];
  assert.equal(stored.tokenHash, crypto.createHash('sha256').update(login.token).digest('hex'));
  assert.notEqual(stored.tokenHash, login.token);

  const user = await service.authenticateSession(login.token);
  assert.deepEqual(user, { id: login.user.id, email: 'user@example.com' });

  for (const bad of [null, undefined, '', 'short', 'x'.repeat(201), `${login.token}x`]) {
    assert.equal(await service.authenticateSession(bad), null);
  }

  // Expired session returns null (fake clock advanced beyond ttl).
  nowRef.value += 61 * 1000;
  assert.equal(await service.authenticateSession(login.token), null);

  // Fresh login, then logout invalidates it.
  nowRef.value = Date.now();
  const login2 = await service.login('user@example.com', 'correct-password', { ip: '203.0.113.2' });
  assert.ok(await service.authenticateSession(login2.token));
  await service.logout(login2.token);
  assert.equal(await service.authenticateSession(login2.token), null);
  await service.logout('unknown-token');
  await service.logout(null);
  await service.close();
});

test('login rejects bad credentials generically and rate limits per ip+email', async () => {
  const nowRef = { value: Date.now() };
  const { service } = makeService({ nowRef });
  await service.seedUser({ email: 'user@example.com', password: 'correct-password' });
  await service.seedUser({ email: 'ratelimit@example.com', password: 'correct-password' });
  await service.seedUser({ email: 'second@example.com', password: 'correct-password' });

  for (const [email, password] of [
    ['user@example.com', 'wrong-password'],
    ['missing@example.com', 'correct-password'],
    ['not-an-email', 'correct-password'],
    ['user@example.com', 'short'],
    ['', ''],
  ]) {
    await assert.rejects(
      () => service.login(email, password, { ip: '198.51.100.9' }),
      (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.statusCode, 401);
        assert.equal(err.code, 'invalid_credentials');
        assert.equal(err.message, 'Invalid email or password');
        return true;
      },
    );
  }

  const ip = '203.0.113.50';
  for (let i = 0; i < 10; i += 1) {
    await assert.rejects(
      () => service.login('ratelimit@example.com', `bad-password-${i}`, { ip }),
      assertAppError(401, 'invalid_credentials'),
    );
  }
  let limited;
  try {
    await service.login('ratelimit@example.com', 'correct-password', { ip });
  } catch (err) {
    limited = err;
  }
  assert.ok(limited instanceof AppError);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.code, 'too_many_attempts');
  assert.match(limited.message, /Too many login attempts/);

  // Same email from another IP is also blocked by the global email bucket.
  await assert.rejects(
    () => service.login('ratelimit@example.com', 'correct-password', { ip: '203.0.113.51' }),
    assertAppError(429, 'too_many_attempts'),
  );
  // Different email on the same IP uses separate buckets and still succeeds.
  const otherEmail = await service.login('second@example.com', 'correct-password', { ip });
  assert.equal(otherEmail.user.email, 'second@example.com');

  // Window expiry restores access for the limited keys.
  nowRef.value += 5 * 60 * 1000 + 1000;
  const afterWindow = await service.login('ratelimit@example.com', 'correct-password', { ip });
  assert.equal(afterWindow.user.email, 'ratelimit@example.com');

  // Successful login clears accumulated failures for both buckets.
  for (let i = 0; i < 9; i += 1) {
    await assert.rejects(
      () => service.login('second@example.com', 'wrong-password', { ip: '203.0.113.52' }),
      assertAppError(401, 'invalid_credentials'),
    );
  }
  await service.login('second@example.com', 'correct-password', { ip: '203.0.113.52' });
  for (let i = 0; i < 9; i += 1) {
    await assert.rejects(
      () => service.login('second@example.com', 'wrong-password', { ip: '203.0.113.52' }),
      assertAppError(401, 'invalid_credentials'),
    );
  }
  const stillAllowed = await service.login('second@example.com', 'correct-password', { ip: '203.0.113.52' });
  assert.equal(stillAllowed.user.email, 'second@example.com');
});

test('login limits failures per email globally across different IPs', async () => {
  const nowRef = { value: Date.now() };
  const { service } = makeService({ nowRef });
  await service.seedUser({ email: 'target@example.com', password: 'correct-password' });

  for (let i = 0; i < 10; i += 1) {
    const ip = `198.51.100.${20 + i}`;
    await assert.rejects(
      () => service.login('target@example.com', 'wrong-password', { ip }),
      assertAppError(401, 'invalid_credentials'),
    );
  }
  // Fresh IP is still blocked by the global email bucket.
  let limited;
  try {
    await service.login('target@example.com', 'correct-password', { ip: '203.0.113.250' });
  } catch (err) {
    limited = err;
  }
  assert.ok(limited instanceof AppError);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.code, 'too_many_attempts');

  // Another email is unaffected.
  await service.seedUser({ email: 'other@example.com', password: 'other-password-1' });
  const other = await service.login('other@example.com', 'other-password-1', { ip: '203.0.113.251' });
  assert.equal(other.user.email, 'other@example.com');

  // After the window expires, the same email can sign in again.
  nowRef.value += 5 * 60 * 1000 + 1000;
  const recovered = await service.login('  TARGET@Example.com ', 'correct-password', { ip: '203.0.113.252' });
  assert.equal(recovered.user.email, 'target@example.com');

  // Malformed emails still count under the normalized trimmed lowercase key.
  for (let i = 0; i < 10; i += 1) {
    const ip = `198.51.100.${60 + i}`;
    await assert.rejects(
      () => service.login('  Not-An-Email ', 'irrelevant-password', { ip }),
      assertAppError(401, 'invalid_credentials'),
    );
  }
  let invalidLimited;
  try {
    await service.login('not-an-email', 'irrelevant-password', { ip: '203.0.113.253' });
  } catch (err) {
    invalidLimited = err;
  }
  assert.ok(invalidLimited instanceof AppError);
  assert.equal(invalidLimited.statusCode, 429);
  assert.equal(invalidLimited.code, 'too_many_attempts');
});

test('login caps concurrent scrypt work and rejects excess with 429', async () => {
  const { service } = makeService({ maxScryptConcurrent: 1, maxScryptQueue: 1 });
  await service.seedUser({ email: 'slots@example.com', password: 'correct-password' });

  const results = await Promise.allSettled([
    service.login('slots@example.com', 'correct-password', { ip: '198.51.100.101' }),
    service.login('slots@example.com', 'correct-password', { ip: '198.51.100.102' }),
    service.login('slots@example.com', 'correct-password', { ip: '198.51.100.103' }),
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 2);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof AppError);
  assert.equal(rejected[0].reason.statusCode, 429);
  assert.equal(rejected[0].reason.code, 'too_many_attempts');
  assert.equal(fulfilled.every((r) => r.value.user.email === 'slots@example.com'), true);
  assert.equal(service._scryptActive, 0);
  assert.equal(service._scryptQueue.length, 0);

  // Slots are released after the burst.
  const after = await service.login('slots@example.com', 'correct-password', { ip: '198.51.100.104' });
  assert.equal(after.user.email, 'slots@example.com');
  assert.equal(service._scryptActive, 0);
});

test('MemoryUserStore supports seeded users and duplicate email errors', async () => {
  const hash = await hashPassword('password-123');
  const store = new MemoryUserStore({
    users: [{ id: '7', email: 'seeded@example.com', passwordHash: hash }],
  });
  await store.init();
  const found = await store.findUserByEmail('SEEDED@example.com');
  assert.deepEqual(found, { id: '7', email: 'seeded@example.com', passwordHash: hash });
  assert.deepEqual(await store.findUserById('7'), { id: '7', email: 'seeded@example.com' });
  assert.equal(await store.findUserById('999'), null);
  assert.equal(await store.findUserByEmail('nope@example.com'), null);

  const created = await store.createUser({ email: 'new@example.com', passwordHash: hash });
  assert.equal(created.email, 'new@example.com');
  assert.notEqual(created.id, '7');
  await assert.rejects(
    () => store.createUser({ email: 'NEW@example.com', passwordHash: hash }),
    (err) => err.code === '23505',
  );

  await store.createSession({ tokenHash: 'a'.repeat(64), userId: created.id, expiresAt: Date.now() + 10000 });
  const session = await store.findSession('a'.repeat(64));
  assert.equal(session.tokenHash, 'a'.repeat(64));
  assert.equal(session.user.email, 'new@example.com');
  assert.ok(session.expiresAt instanceof Date);
  await store.deleteSession('a'.repeat(64));
  assert.equal(await store.findSession('a'.repeat(64)), null);

  await store.createSession({ tokenHash: 'b'.repeat(64), userId: created.id, expiresAt: Date.now() - 1000 });
  assert.equal(await store.findSession('b'.repeat(64)), null);
  await store.createSession({ tokenHash: 'c'.repeat(64), userId: created.id, expiresAt: Date.now() + 10000 });
  assert.equal(store.sessions.has('c'.repeat(64)), true);
  await store.deleteExpiredSessions();
  assert.equal(store.sessions.has('c'.repeat(64)), true);
  await store.close();
});

test('PostgresUserStore builds pool config and maps queries', async () => {
  assert.throws(() => new PostgresUserStore({ connectionString: '' }), /connectionString/);
  const store = new PostgresUserStore({
    connectionString: 'postgres://user:pass@db.example:5432/zlambda?sslmode=require',
    logger: quietLogger,
    max: 2,
  });
  assert.equal(store.pool.options.max, 2);
  assert.equal(store.pool.options.idleTimeoutMillis, 10000);
  assert.equal(store.pool.options.connectionTimeoutMillis, 10000);
  assert.equal(store.pool.options.ssl.rejectUnauthorized, false);

  const plain = new PostgresUserStore({ connectionString: 'postgres://user:pass@localhost:5432/zlambda', logger: quietLogger });
  assert.equal(plain.pool.options.ssl, undefined);
  const explicitFalse = new PostgresUserStore({
    connectionString: 'postgres://user:pass@localhost:5432/zlambda?sslmode=require',
    ssl: false,
    logger: quietLogger,
  });
  assert.equal(explicitFalse.pool.options.ssl, false);

  const calls = [];
  const rows = {
    selectUser: [{ id: '5', email: 'pg@example.com', password_hash: 'hash' }],
    selectSession: [{ token_hash: 'h'.repeat(64), expires_at: new Date(Date.now() + 60000), user_id: '5', email: 'pg@example.com' }],
  };
  store.pool = {
    async query(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (/^CREATE TABLE IF NOT EXISTS users/.test(sql.trim())) return { rows: [], rowCount: 0 };
      if (/^CREATE TABLE IF NOT EXISTS sessions/.test(sql.trim())) return { rows: [], rowCount: 0 };
      if (/^CREATE INDEX/.test(sql.trim())) return { rows: [], rowCount: 0 };
      if (/^DELETE FROM sessions/.test(sql.trim())) return { rows: [], rowCount: 3 };
      if (/^SELECT id, email, password_hash FROM users/.test(sql.trim())) return { rows: rows.selectUser, rowCount: 1 };
      if (/^SELECT id, email FROM users/.test(sql.trim())) return { rows: [{ id: '5', email: 'pg@example.com' }], rowCount: 1 };
      if (/^INSERT INTO users/.test(sql.trim())) return { rows: [{ id: '9', email: params[0] }], rowCount: 1 };
      if (/^INSERT INTO sessions/.test(sql.trim())) return { rows: [], rowCount: 1 };
      if (/^SELECT s\.token_hash/.test(sql.trim())) return { rows: rows.selectSession, rowCount: 1 };
      if (/^DELETE FROM sessions WHERE token_hash/.test(sql.trim())) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    async end() {
      calls.push({ sql: 'END', params: undefined });
    },
  };
  await store.init();
  const ddl = calls.map((c) => c.sql);
  assert.ok(ddl.some((q) => q.includes('CREATE TABLE IF NOT EXISTS users')));
  assert.ok(ddl.some((q) => q.includes('CREATE TABLE IF NOT EXISTS sessions')));
  assert.ok(ddl.some((q) => q.includes('CREATE INDEX IF NOT EXISTS sessions_user_id_idx')));
  assert.ok(ddl.some((q) => q.includes('CREATE INDEX IF NOT EXISTS sessions_expires_at_idx')));

  const user = await store.findUserByEmail('PG@Example.com');
  assert.deepEqual(user, { id: '5', email: 'pg@example.com', passwordHash: 'hash' });
  const byId = await store.findUserById('5');
  assert.deepEqual(byId, { id: '5', email: 'pg@example.com' });
  const created = await store.createUser({ email: 'new@example.com', passwordHash: 'hash2' });
  assert.deepEqual(created, { id: '9', email: 'new@example.com' });

  await store.createSession({ tokenHash: 'h'.repeat(64), userId: '5', expiresAt: Date.now() + 60000 });
  const session = await store.findSession('h'.repeat(64));
  assert.equal(session.user.id, '5');
  assert.equal(session.user.email, 'pg@example.com');
  assert.ok(session.expiresAt instanceof Date);
  await store.deleteSession('h'.repeat(64));
  const removed = await store.deleteExpiredSessions();
  assert.equal(removed, 3);
  await store.close();
  assert.equal(calls[calls.length - 1].sql, 'END');
});
