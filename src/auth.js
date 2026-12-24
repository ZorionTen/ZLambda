import crypto from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';
import { AppError } from './errors.js';

const { Pool } = pg;
const scryptAsync = promisify(crypto.scrypt);

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;
const MAX_TOKEN_LENGTH = 200;
const MIN_TOKEN_LENGTH = 20;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_ATTEMPT_KEYS = 5000;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function normalizeEmail(email) {
  if (typeof email !== 'string') {
    throw new AppError('Invalid email address', { statusCode: 400, code: 'invalid_email' });
  }
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(normalized)) {
    throw new AppError('Invalid email address', { statusCode: 400, code: 'invalid_email' });
  }
  return normalized;
}

export function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new AppError(
      `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
      { statusCode: 400, code: 'invalid_password' },
    );
  }
  return password;
}

export async function hashPassword(password) {
  if (typeof password !== 'string') {
    throw new TypeError('Password must be a string');
  }
  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltB64 = parts[4];
  const hashB64 = parts[5];
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (N < 2 || N > (1 << 20) || (N & (N - 1)) !== 0) return false;
  if (r < 1 || r > 32 || p < 1 || p > 16) return false;
  if (!BASE64URL_RE.test(saltB64) || !BASE64URL_RE.test(hashB64)) return false;
  const salt = Buffer.from(saltB64, 'base64url');
  const expected = Buffer.from(hashB64, 'base64url');
  // Reject non-canonical base64url (tampered trailing bits decode to the same bytes).
  if (salt.toString('base64url') !== saltB64 || expected.toString('base64url') !== hashB64) return false;
  if (salt.length !== SALT_BYTES || expected.length !== SCRYPT_KEYLEN) return false;
  try {
    const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, { N, r, p });
    if (!Buffer.isBuffer(derived) || derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Stores                                                              */
/* ------------------------------------------------------------------ */

export class MemoryUserStore {
  constructor({ users = [], now = () => Date.now() } = {}) {
    this.usersById = new Map();
    this.usersByEmail = new Map();
    this.sessions = new Map();
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._nextId = 1;
    if (Array.isArray(users)) {
      for (const u of users) {
        if (!u || typeof u.email !== 'string') continue;
        const id = u.id !== undefined ? String(u.id) : String(this._nextId++);
        const stored = { id, email: u.email, passwordHash: u.passwordHash };
        this.usersById.set(id, stored);
        this.usersByEmail.set(u.email.trim().toLowerCase(), id);
        const numeric = Number(id);
        if (Number.isFinite(numeric) && numeric >= this._nextId) this._nextId = Math.floor(numeric) + 1;
      }
    }
  }

  setClock(now) {
    if (typeof now === 'function') this._now = now;
  }

  async init() {}

  async findUserByEmail(email) {
    const id = this.usersByEmail.get(String(email).trim().toLowerCase());
    if (!id) return null;
    const u = this.usersById.get(id);
    if (!u) return null;
    return { id: u.id, email: u.email, passwordHash: u.passwordHash };
  }

  async findUserById(id) {
    const u = this.usersById.get(String(id));
    if (!u) return null;
    return { id: u.id, email: u.email };
  }

  async createUser({ email, passwordHash }) {
    if (typeof email !== 'string' || typeof passwordHash !== 'string') {
      throw new Error('createUser requires email and passwordHash');
    }
    const key = email.trim().toLowerCase();
    if (this.usersByEmail.has(key)) {
      const err = new Error('User already exists');
      err.code = '23505';
      throw err;
    }
    const id = String(this._nextId++);
    const user = { id, email, passwordHash };
    this.usersById.set(id, user);
    this.usersByEmail.set(key, id);
    return { id, email };
  }

  async createSession({ tokenHash, userId, expiresAt }) {
    const exp = expiresAt instanceof Date ? expiresAt.getTime() : Number(expiresAt);
    this.sessions.set(String(tokenHash), { tokenHash: String(tokenHash), userId: String(userId), expiresAt: exp });
    this._sweepExpired();
  }

  async findSession(tokenHash) {
    const s = this.sessions.get(String(tokenHash));
    if (!s) return null;
    if (s.expiresAt <= this._now()) {
      this.sessions.delete(String(tokenHash));
      return null;
    }
    const user = this.usersById.get(s.userId);
    if (!user) return null;
    return {
      tokenHash: s.tokenHash,
      expiresAt: new Date(s.expiresAt),
      user: { id: user.id, email: user.email },
    };
  }

  async deleteSession(tokenHash) {
    this.sessions.delete(String(tokenHash));
  }

  async deleteExpiredSessions() {
    const now = this._now();
    let removed = 0;
    for (const [hash, s] of this.sessions) {
      if (s.expiresAt <= now) {
        this.sessions.delete(hash);
        removed += 1;
      }
    }
    return removed;
  }

  async close() {}

  _sweepExpired() {
    const now = this._now();
    for (const [hash, s] of this.sessions) {
      if (s.expiresAt <= now) this.sessions.delete(hash);
    }
  }
}

export class PostgresUserStore {
  constructor({ connectionString, logger = console, max = 3, ssl } = {}) {
    if (typeof connectionString !== 'string' || connectionString.trim() === '') {
      throw new Error('PostgresUserStore requires a connectionString');
    }
    this.connectionString = connectionString;
    this.logger = logger || console;
    const resolvedSsl = ssl ?? (/sslmode=require/i.test(connectionString) ? { rejectUnauthorized: false } : undefined);
    this.pool = new Pool({
      connectionString,
      max,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000,
      ssl: resolvedSsl,
    });
    this.pool.on('error', (err) => {
      (this.logger.error || this.logger.log)?.call(
        this.logger,
        `[auth] PostgreSQL pool error: ${err?.message || err}`,
      );
    });
  }

  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id BIGSERIAL PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash CHAR(64) PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await this.pool.query('CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id)');
    await this.pool.query('CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions(expires_at)');
    try {
      await this.deleteExpiredSessions();
    } catch (err) {
      (this.logger.warn || this.logger.log)?.call(
        this.logger,
        `[auth] Failed to prune expired sessions during init: ${err?.message || err}`,
      );
    }
  }

  async findUserByEmail(email) {
    const result = await this.pool.query(
      'SELECT id, email, password_hash FROM users WHERE email = $1',
      [String(email).trim().toLowerCase()],
    );
    const row = result.rows[0];
    if (!row) return null;
    return { id: String(row.id), email: row.email, passwordHash: row.password_hash };
  }

  async findUserById(id) {
    const result = await this.pool.query('SELECT id, email FROM users WHERE id = $1', [String(id)]);
    const row = result.rows[0];
    if (!row) return null;
    return { id: String(row.id), email: row.email };
  }

  async createUser({ email, passwordHash }) {
    const result = await this.pool.query(
      'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
      [email, passwordHash],
    );
    const row = result.rows[0];
    return { id: String(row.id), email: row.email };
  }

  async createSession({ tokenHash, userId, expiresAt }) {
    const exp = expiresAt instanceof Date ? expiresAt : new Date(Number(expiresAt));
    await this.pool.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [String(tokenHash), String(userId), exp],
    );
    this.deleteExpiredSessions().catch(() => {});
  }

  async findSession(tokenHash) {
    const result = await this.pool.query(
      `SELECT s.token_hash, s.expires_at, u.id AS user_id, u.email
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [String(tokenHash)],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      tokenHash: row.token_hash,
      expiresAt: row.expires_at,
      user: { id: String(row.user_id), email: row.email },
    };
  }

  async deleteSession(tokenHash) {
    await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [String(tokenHash)]);
  }

  async deleteExpiredSessions() {
    const result = await this.pool.query('DELETE FROM sessions WHERE expires_at <= now()');
    return result.rowCount ?? 0;
  }

  async close() {
    await this.pool.end();
  }
}

/* ------------------------------------------------------------------ */
/* AuthService                                                         */
/* ------------------------------------------------------------------ */

export class AuthService {
  constructor({
    store,
    sessionTtlMs = 7 * 24 * 60 * 60 * 1000,
    logger = console,
    now = () => Date.now(),
    maxLoginAttempts = 10,
    loginWindowMs = 5 * 60 * 1000,
    maxScryptConcurrent = 2,
    maxScryptQueue = 20,
  } = {}) {
    if (!store) throw new Error('AuthService requires a store');
    this.store = store;
    this.sessionTtlMs = Number.isFinite(Number(sessionTtlMs)) && Number(sessionTtlMs) > 0
      ? Math.floor(Number(sessionTtlMs))
      : 7 * 24 * 60 * 60 * 1000;
    this.logger = logger || console;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.maxLoginAttempts = Number.isInteger(maxLoginAttempts) && maxLoginAttempts > 0 ? maxLoginAttempts : 10;
    this.loginWindowMs = Number.isFinite(Number(loginWindowMs)) && Number(loginWindowMs) > 0
      ? Math.floor(Number(loginWindowMs))
      : 5 * 60 * 1000;
    this.maxScryptConcurrent = Number.isInteger(maxScryptConcurrent) && maxScryptConcurrent > 0
      ? maxScryptConcurrent
      : 2;
    this.maxScryptQueue = Number.isInteger(maxScryptQueue) && maxScryptQueue >= 0 ? maxScryptQueue : 20;
    this.loginAttempts = new Map();
    this._dummyHashPromise = null;
    this._scryptActive = 0;
    this._scryptQueue = [];
    if (typeof this.store.setClock === 'function') this.store.setClock(this.now);
  }

  _tooManyAttemptsError() {
    return new AppError('Too many login attempts; try again later', {
      statusCode: 429,
      code: 'too_many_attempts',
    });
  }

  async _withScryptSlot(fn) {
    if (this._scryptActive >= this.maxScryptConcurrent) {
      if (this._scryptQueue.length >= this.maxScryptQueue) {
        throw this._tooManyAttemptsError();
      }
      await new Promise((resolve) => {
        this._scryptQueue.push(resolve);
      });
    } else {
      this._scryptActive += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this._scryptQueue.shift();
      if (next) next();
      else this._scryptActive -= 1;
    }
  }

  _nowMs() {
    return Number(this.now());
  }

  async init() {
    if (typeof this.store.init === 'function') await this.store.init();
  }

  async seedUser({ email, password } = {}) {
    const normalized = normalizeEmail(email);
    validatePassword(password);
    const existing = await this.store.findUserByEmail(normalized);
    if (existing) {
      return { created: false, user: { id: String(existing.id), email: existing.email } };
    }
    const passwordHash = await hashPassword(password);
    try {
      const created = await this.store.createUser({ email: normalized, passwordHash });
      const user = { id: String(created.id), email: created.email };
      this.logger.log?.(`[auth] Seeded user ${user.email}`);
      return { created: true, user };
    } catch (err) {
      if (err && err.code === '23505') {
        const again = await this.store.findUserByEmail(normalized);
        if (again) return { created: false, user: { id: String(again.id), email: again.email } };
      }
      throw err;
    }
  }

  _attemptKey(ip, email) {
    return `${typeof ip === 'string' && ip.trim() !== '' ? ip.trim() : 'unknown'}|${email}`;
  }

  _emailKey(email) {
    return `${email}|*`;
  }

  _loginKeys(ip, normalizedEmail) {
    return [this._attemptKey(ip, normalizedEmail), this._emailKey(normalizedEmail)];
  }

  _pruneAttempts(cutoff) {
    for (const [key, arr] of this.loginAttempts) {
      const fresh = Array.isArray(arr) ? arr.filter((t) => t > cutoff) : [];
      if (fresh.length === 0) this.loginAttempts.delete(key);
      else this.loginAttempts.set(key, fresh);
    }
  }

  _checkLoginLimit(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    const nowMs = this._nowMs();
    const cutoff = nowMs - this.loginWindowMs;
    const freshByKey = new Map();
    for (const key of list) {
      const existing = this.loginAttempts.get(key) || [];
      const fresh = existing.filter((t) => typeof t === 'number' && t > cutoff);
      if (fresh.length >= this.maxLoginAttempts) {
        this.loginAttempts.set(key, fresh);
        throw this._tooManyAttemptsError();
      }
      freshByKey.set(key, fresh);
    }
    for (const [key, fresh] of freshByKey) {
      const existing = this.loginAttempts.get(key);
      if (!existing || fresh.length !== existing.length) this.loginAttempts.set(key, fresh);
    }
    return freshByKey;
  }

  _recordLoginFailure(keys, freshByKey) {
    const list = Array.isArray(keys) ? keys : [keys];
    const nowMs = this._nowMs();
    for (const key of list) {
      const fresh = freshByKey && freshByKey.get ? freshByKey.get(key) : undefined;
      const next = Array.isArray(fresh) ? fresh.slice() : [];
      next.push(nowMs);
      this.loginAttempts.set(key, next);
    }
    if (this.loginAttempts.size > MAX_ATTEMPT_KEYS) {
      this._pruneAttempts(nowMs - this.loginWindowMs);
    }
  }

  _clearLoginAttempts(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) this.loginAttempts.delete(key);
  }

  _invalidCredentials() {
    return new AppError('Invalid email or password', {
      statusCode: 401,
      code: 'invalid_credentials',
    });
  }

  async login(email, password, { ip = 'unknown' } = {}) {
    let normalizedEmail = '';
    let emailValid = false;
    try {
      normalizedEmail = normalizeEmail(email);
      emailValid = true;
    } catch {
      normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase().slice(0, MAX_EMAIL_LENGTH) : '';
    }
    const keys = this._loginKeys(ip, normalizedEmail);
    const freshByKey = this._checkLoginLimit(keys);

    let passwordValid = false;
    try {
      validatePassword(password);
      passwordValid = true;
    } catch {
      passwordValid = false;
    }

    if (!emailValid || !passwordValid) {
      this._recordLoginFailure(keys, freshByKey);
      throw this._invalidCredentials();
    }

    const user = await this.store.findUserByEmail(normalizedEmail);
    if (!user) {
      if (!this._dummyHashPromise) {
        const p = this._withScryptSlot(() => hashPassword(crypto.randomBytes(16).toString('hex')));
        this._dummyHashPromise = p;
        p.catch(() => {
          if (this._dummyHashPromise === p) this._dummyHashPromise = null;
        });
      }
      const dummyHash = await this._dummyHashPromise;
      await this._withScryptSlot(() => verifyPassword(password, dummyHash));
      this._recordLoginFailure(keys, freshByKey);
      throw this._invalidCredentials();
    }

    const valid = await this._withScryptSlot(() => verifyPassword(password, user.passwordHash));
    if (!valid) {
      this._recordLoginFailure(keys, freshByKey);
      throw this._invalidCredentials();
    }

    this._clearLoginAttempts(keys);
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const expiresAt = this._nowMs() + this.sessionTtlMs;
    const userId = String(user.id);
    await this.store.createSession({ tokenHash, userId, expiresAt });
    return {
      user: { id: userId, email: user.email },
      token,
      expiresAt,
    };
  }

  async authenticateSession(token) {
    if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) return null;
    const tokenHash = sha256Hex(token);
    const session = await this.store.findSession(tokenHash);
    if (!session || !session.user) return null;
    const expiresAt = session.expiresAt instanceof Date ? session.expiresAt.getTime() : Number(session.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= this._nowMs()) return null;
    return { id: String(session.user.id), email: session.user.email };
  }

  async logout(token) {
    if (typeof token !== 'string' || token === '') return;
    try {
      await this.store.deleteSession(sha256Hex(token));
    } catch (err) {
      (this.logger.warn || this.logger.log)?.call(this.logger, `[auth] Logout failed: ${err?.message || err}`);
    }
  }

  async close() {
    if (typeof this.store.close === 'function') await this.store.close();
  }
}
