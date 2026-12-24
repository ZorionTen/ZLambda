import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';

const scryptAsync = promisify(crypto.scrypt);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const SHEETS_BASE_URL = 'https://sheets.googleapis.com/v4';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const SHEETS_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SHEETS_TIMEOUT_MS = 15000;
const SHEETS_RETRY_DELAYS_MS = [500, 1500];
const USERS_HEADER = ['id', 'email', 'password_hash', 'created_at', 'updated_at'];
const SESSIONS_HEADER = ['token_hash', 'user_id', 'email', 'expires_at', 'created_at', 'updated_at'];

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
/* Service account parsing                                             */
/* ------------------------------------------------------------------ */

function validateServiceAccount(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid GOOGLE_SERVICE_ACCOUNT_JSON: expected a JSON object');
  }
  if (typeof parsed.client_email !== 'string' || parsed.client_email.trim() === '') {
    throw new Error('Invalid GOOGLE_SERVICE_ACCOUNT_JSON: missing client_email');
  }
  if (typeof parsed.private_key !== 'string' || parsed.private_key.trim() === '') {
    throw new Error('Invalid GOOGLE_SERVICE_ACCOUNT_JSON: missing private_key');
  }
  return parsed;
}

export function parseServiceAccountJson(serviceAccountJson) {
  if (serviceAccountJson && typeof serviceAccountJson === 'object' && !Array.isArray(serviceAccountJson)) {
    return validateServiceAccount(serviceAccountJson);
  }
  if (typeof serviceAccountJson !== 'string' || serviceAccountJson.trim() === '') {
    throw new Error('Invalid GOOGLE_SERVICE_ACCOUNT_JSON: expected JSON or base64-encoded JSON');
  }
  const raw = serviceAccountJson.trim();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    } catch {
      throw new Error('Invalid GOOGLE_SERVICE_ACCOUNT_JSON: expected JSON or base64-encoded JSON');
    }
  }
  return validateServiceAccount(parsed);
}

/* ------------------------------------------------------------------ */
/* In-memory store (tests, e2e)                                        */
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

/* ------------------------------------------------------------------ */
/* File backend + JSON document store (local dev / tests)              */
/* ------------------------------------------------------------------ */

export class FileAuthBackend {
  constructor({ filePath, logger = console } = {}) {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      throw new Error('FileAuthBackend requires a filePath');
    }
    this.filePath = filePath;
    this.logger = logger || console;
  }

  async read() {
    let text;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw new Error(`Failed to read auth file ${this.filePath}: ${err?.message || err}`);
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(`Invalid auth file ${this.filePath}: not valid JSON (${err?.message || err})`);
    }
  }

  async write(doc) {
    const dir = path.dirname(this.filePath);
    const payload = `${JSON.stringify(doc, null, 2)}\n`;
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, this.filePath);
    } catch (err) {
      try {
        await unlink(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw new Error(`Failed to write auth file ${this.filePath}: ${err?.message || err}`);
    }
  }
}

function defaultAuthDoc() {
  return { version: 1, nextUserId: 1, users: [], sessions: [] };
}

function normalizeAuthDoc(raw, nowMs) {
  if (raw === null || raw === undefined) return { doc: defaultAuthDoc(), changed: true };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1
    || !Array.isArray(raw.users) || !Array.isArray(raw.sessions)) {
    throw new Error('Invalid auth database: expected { version: 1, users: [...], sessions: [...] }');
  }
  let changed = false;
  const users = [];
  const seenIds = new Set();
  const seenEmails = new Set();
  let maxId = 0;
  for (const u of raw.users) {
    if (!u || typeof u !== 'object') { changed = true; continue; }
    const id = u.id === undefined || u.id === null ? '' : String(u.id);
    const email = typeof u.email === 'string' ? u.email.trim().toLowerCase() : '';
    const passwordHash = typeof u.passwordHash === 'string' ? u.passwordHash : '';
    if (!id || !email || !passwordHash || seenIds.has(id) || seenEmails.has(email)) {
      changed = true;
      continue;
    }
    let createdAt = typeof u.createdAt === 'string' && u.createdAt !== '' ? u.createdAt : '';
    if (!createdAt) { createdAt = new Date(nowMs).toISOString(); changed = true; }
    if (email !== u.email) changed = true;
    if (id !== u.id) changed = true;
    seenIds.add(id);
    seenEmails.add(email);
    users.push({ id, email, passwordHash, createdAt });
    const numeric = Number(id);
    if (Number.isInteger(numeric) && numeric > maxId) maxId = numeric;
  }
  const nextUserId = Math.max(maxId + 1, users.length + 1);
  let rawNext = raw.nextUserId;
  if (!Number.isInteger(rawNext) || rawNext < nextUserId) {
    changed = true;
    rawNext = nextUserId;
  }
  const sessions = [];
  const seenTokens = new Set();
  for (const s of raw.sessions) {
    if (!s || typeof s !== 'object') { changed = true; continue; }
    const tokenHash = typeof s.tokenHash === 'string' ? s.tokenHash : '';
    const userId = s.userId === undefined || s.userId === null ? '' : String(s.userId);
    const expiresAt = typeof s.expiresAt === 'number' ? s.expiresAt : Number(s.expiresAt);
    if (!tokenHash || !userId || !Number.isFinite(expiresAt) || seenTokens.has(tokenHash)) {
      changed = true;
      continue;
    }
    if (expiresAt <= nowMs) { changed = true; continue; }
    let createdAt = typeof s.createdAt === 'string' && s.createdAt !== '' ? s.createdAt : '';
    if (!createdAt) { createdAt = new Date(nowMs).toISOString(); changed = true; }
    if (userId !== s.userId || typeof s.expiresAt !== 'number') changed = true;
    seenTokens.add(tokenHash);
    sessions.push({ tokenHash, userId, expiresAt, createdAt });
  }
  const doc = { version: 1, nextUserId: rawNext, users, sessions };
  if (raw.nextUserId !== rawNext) changed = true;
  return { doc, changed };
}

export class JsonUserStore {
  constructor({ backend, logger = console, now = () => Date.now() } = {}) {
    if (!backend || typeof backend.read !== 'function' || typeof backend.write !== 'function') {
      throw new Error('JsonUserStore requires a backend with read() and write()');
    }
    this.backend = backend;
    this.logger = logger || console;
    this._now = typeof now === 'function' ? now : () => Date.now();
    this.doc = null;
    this._usersByEmail = new Map();
    this._usersById = new Map();
    this._sessions = new Map();
    this._queue = Promise.resolve();
  }

  setClock(now) {
    if (typeof now === 'function') this._now = now;
  }

  _enqueue(fn) {
    const run = this._queue.then(() => fn());
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  _assertLoaded() {
    if (!this.doc) throw new Error('JsonUserStore is not initialized');
  }

  _assign(doc) {
    this.doc = doc;
    this._usersByEmail = new Map();
    this._usersById = new Map();
    for (const u of doc.users) {
      this._usersByEmail.set(u.email, u);
      this._usersById.set(u.id, u);
    }
    this._sessions = new Map();
    for (const s of doc.sessions) this._sessions.set(s.tokenHash, s);
  }

  async init() {
    return this._enqueue(async () => {
      const raw = await this.backend.read();
      const { doc, changed } = normalizeAuthDoc(raw, this._now());
      if (changed) await this.backend.write(doc);
      this._assign(doc);
    });
  }

  async findUserByEmail(email) {
    if (!this.doc) return null;
    const u = this._usersByEmail.get(String(email).trim().toLowerCase());
    if (!u) return null;
    return { id: u.id, email: u.email, passwordHash: u.passwordHash };
  }

  async findUserById(id) {
    if (!this.doc) return null;
    const u = this._usersById.get(String(id));
    if (!u) return null;
    return { id: u.id, email: u.email };
  }

  async createUser({ email, passwordHash }) {
    if (typeof email !== 'string' || typeof passwordHash !== 'string') {
      throw new Error('createUser requires email and passwordHash');
    }
    return this._enqueue(async () => {
      this._assertLoaded();
      const normalized = email.trim().toLowerCase();
      if (this._usersByEmail.has(normalized)) {
        const err = new Error('User already exists');
        err.code = '23505';
        throw err;
      }
      const candidate = structuredClone(this.doc);
      const id = String(candidate.nextUserId);
      candidate.nextUserId += 1;
      const user = {
        id,
        email: normalized,
        passwordHash,
        createdAt: new Date(this._now()).toISOString(),
      };
      candidate.users.push(user);
      await this.backend.write(candidate);
      this._assign(candidate);
      return { id: user.id, email: user.email };
    });
  }

  async createSession({ tokenHash, userId, expiresAt }) {
    const exp = expiresAt instanceof Date ? expiresAt.getTime() : Number(expiresAt);
    const hash = String(tokenHash);
    const uid = String(userId);
    if (!hash || !uid || !Number.isFinite(exp)) {
      throw new Error('createSession requires tokenHash, userId and numeric expiresAt');
    }
    return this._enqueue(async () => {
      this._assertLoaded();
      const nowMs = this._now();
      const candidate = structuredClone(this.doc);
      candidate.sessions = candidate.sessions.filter((s) => s.expiresAt > nowMs && s.tokenHash !== hash);
      candidate.sessions.push({
        tokenHash: hash,
        userId: uid,
        expiresAt: exp,
        createdAt: new Date(nowMs).toISOString(),
      });
      await this.backend.write(candidate);
      this._assign(candidate);
    });
  }

  async findSession(tokenHash) {
    if (!this.doc) return null;
    const hash = String(tokenHash);
    const s = this._sessions.get(hash);
    if (!s) return null;
    const format = (sess) => {
      const user = this._usersById.get(sess.userId);
      if (!user) return null;
      return {
        tokenHash: sess.tokenHash,
        expiresAt: new Date(sess.expiresAt),
        user: { id: user.id, email: user.email },
      };
    };
    if (s.expiresAt > this._now()) return format(s);
    return this._enqueue(async () => {
      this._assertLoaded();
      const current = this._sessions.get(hash);
      if (!current) return null;
      if (current.expiresAt > this._now()) return format(current);
      const candidate = structuredClone(this.doc);
      candidate.sessions = candidate.sessions.filter((row) => row.tokenHash !== hash);
      await this.backend.write(candidate);
      this._assign(candidate);
      return null;
    });
  }

  async deleteSession(tokenHash) {
    const hash = String(tokenHash);
    return this._enqueue(async () => {
      this._assertLoaded();
      if (!this._sessions.has(hash)) return;
      const candidate = structuredClone(this.doc);
      candidate.sessions = candidate.sessions.filter((s) => s.tokenHash !== hash);
      await this.backend.write(candidate);
      this._assign(candidate);
    });
  }

  async deleteExpiredSessions() {
    return this._enqueue(async () => {
      this._assertLoaded();
      const nowMs = this._now();
      const expired = this.doc.sessions.filter((s) => s.expiresAt <= nowMs);
      if (expired.length === 0) return 0;
      const candidate = structuredClone(this.doc);
      candidate.sessions = candidate.sessions.filter((s) => s.expiresAt > nowMs);
      await this.backend.write(candidate);
      this._assign(candidate);
      return expired.length;
    });
  }

  async close() {}
}

/* ------------------------------------------------------------------ */
/* Google Sheets client + user store                                   */
/* ------------------------------------------------------------------ */

export class GoogleSheetsClient {
  constructor({
    serviceAccountJson,
    spreadsheetId,
    usersTab = 'Users',
    sessionsTab = 'Sessions',
    logger = console,
    fetchImpl = globalThis.fetch,
    tokenUri,
    baseUrl = SHEETS_BASE_URL,
  } = {}) {
    if (typeof spreadsheetId !== 'string' || spreadsheetId.trim() === '') {
      throw new Error('GoogleSheetsClient requires spreadsheetId');
    }
    if (typeof fetchImpl !== 'function') {
      throw new Error('GoogleSheetsClient requires a fetch implementation');
    }
    const creds = parseServiceAccountJson(serviceAccountJson);
    this.spreadsheetId = spreadsheetId.trim();
    this.clientEmail = creds.client_email;
    this.privateKey = creds.private_key;
    this.tokenUri = tokenUri || creds.token_uri || SHEETS_TOKEN_URI;
    this.baseUrl = String(baseUrl || SHEETS_BASE_URL).replace(/\/+$/, '');
    this.usersTab = usersTab || 'Users';
    this.sessionsTab = sessionsTab || 'Sessions';
    this.logger = logger || console;
    this.fetchImpl = fetchImpl;
    this._accessToken = null;
    this._tokenExpiresAt = 0;
    this._sheetIds = new Map();
    this._tabsEnsured = false;
    this._ensureTabsPromise = null;
  }

  _buildAssertion() {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claims = {
      iss: this.clientEmail,
      scope: SHEETS_SCOPE,
      aud: this.tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    };
    const encode = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    const unsigned = `${encode(header)}.${encode(claims)}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const signature = signer.sign(this.privateKey).toString('base64url');
    return `${unsigned}.${signature}`;
  }

  async getAccessToken() {
    if (this._accessToken && Date.now() < this._tokenExpiresAt - 60000) return this._accessToken;
    const assertion = this._buildAssertion();
    let res;
    let text;
    try {
      res = await this.fetchImpl(this.tokenUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
        signal: AbortSignal.timeout(SHEETS_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      throw new Error(`Google OAuth token request failed: ${err?.message || err}`);
    }
    if (!res.ok) {
      throw new Error(`Google OAuth token request failed (${res.status}): ${String(text || '').slice(0, 300)}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('Google OAuth token response was not valid JSON');
    }
    if (!data || typeof data.access_token !== 'string' || data.access_token === '') {
      throw new Error('Google OAuth token response missing access_token');
    }
    const expiresIn = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
    this._accessToken = data.access_token;
    this._tokenExpiresAt = Date.now() + expiresIn * 1000;
    return this._accessToken;
  }

  async api(method, urlOrPath, body) {
    const url = /^https?:\/\//.test(urlOrPath)
      ? urlOrPath
      : `${this.baseUrl}${urlOrPath.startsWith('/') ? '' : '/'}${urlOrPath}`;
    let pathLabel;
    try {
      pathLabel = new URL(url).pathname;
    } catch {
      pathLabel = 'request';
    }
    let attempt = 0;
    let authRetried = false;
    for (;;) {
      const token = await this.getAccessToken();
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      let res;
      let text;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(SHEETS_TIMEOUT_MS),
        });
        text = await res.text();
      } catch (err) {
        if (attempt < SHEETS_RETRY_DELAYS_MS.length) {
          await sleep(SHEETS_RETRY_DELAYS_MS[attempt] ?? 1500);
          attempt += 1;
          continue;
        }
        throw new Error(`Google Sheets API ${method} ${pathLabel} request failed: ${err?.message || err}`);
      }
      if (res.status === 401 && !authRetried) {
        authRetried = true;
        this._accessToken = null;
        this._tokenExpiresAt = 0;
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < SHEETS_RETRY_DELAYS_MS.length) {
        await sleep(SHEETS_RETRY_DELAYS_MS[attempt] ?? 1500);
        attempt += 1;
        continue;
      }
      if (!res.ok) {
        throw new Error(
          `Google Sheets API ${method} ${pathLabel} failed (${res.status}): ${String(text || '').slice(0, 300)}`,
        );
      }
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`Google Sheets API ${method} ${pathLabel} returned invalid JSON`);
      }
    }
  }

  async ensureTabs() {
    if (this._tabsEnsured) return;
    if (!this._ensureTabsPromise) {
      this._ensureTabsPromise = this._ensureTabsImpl()
        .then(() => {
          this._tabsEnsured = true;
        })
        .catch((err) => {
          this._ensureTabsPromise = null;
          throw err;
        });
    }
    return this._ensureTabsPromise;
  }

  async _refreshSheetIds() {
    const meta = await this.api(
      'GET',
      `/spreadsheets/${encodeURIComponent(this.spreadsheetId)}?fields=sheets(properties(sheetId,title))`,
    );
    const sheets = Array.isArray(meta?.sheets) ? meta.sheets : [];
    this._sheetIds = new Map();
    for (const sheet of sheets) {
      const props = sheet?.properties;
      if (props && typeof props.title === 'string' && props.sheetId !== undefined) {
        this._sheetIds.set(props.title, props.sheetId);
      }
    }
    return this._sheetIds;
  }

  async _ensureHeader(tab, rangeA1, header) {
    const rows = await this.getValues(`${tab}!${rangeA1}`);
    const first = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0] : [];
    if (first.length === 0 || first[0] === undefined || first[0] === null || first[0] === '') {
      await this.updateValues(`${tab}!${rangeA1}`, [header]);
    }
  }

  async _ensureTabsImpl() {
    await this._refreshSheetIds();
    const addRequests = [];
    for (const title of [this.usersTab, this.sessionsTab]) {
      if (!this._sheetIds.has(title)) {
        addRequests.push({ addSheet: { properties: { title } } });
      }
    }
    if (addRequests.length > 0) {
      await this.api('POST', `/spreadsheets/${encodeURIComponent(this.spreadsheetId)}:batchUpdate`, {
        requests: addRequests,
      });
      await this._refreshSheetIds();
    }
    await this._ensureHeader(this.usersTab, 'A1:E1', USERS_HEADER);
    await this._ensureHeader(this.sessionsTab, 'A1:F1', SESSIONS_HEADER);
  }

  async getValues(range) {
    const data = await this.api(
      'GET',
      `/spreadsheets/${encodeURIComponent(this.spreadsheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE`,
    );
    return Array.isArray(data?.values) ? data.values : [];
  }

  async appendValues(range, rows) {
    return this.api(
      'POST',
      `/spreadsheets/${encodeURIComponent(this.spreadsheetId)}/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      { values: rows },
    );
  }

  async updateValues(range, rows) {
    return this.api(
      'PUT',
      `/spreadsheets/${encodeURIComponent(this.spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=RAW`,
      { values: rows },
    );
  }

  async deleteRows(tabTitle, rowNumbers) {
    if (typeof this._sheetIds.get(tabTitle) !== 'number') {
      await this.ensureTabs();
    }
    const sheetId = this._sheetIds.get(tabTitle);
    if (typeof sheetId !== 'number') {
      throw new Error(`Google Sheets tab not found: ${tabTitle}`);
    }
    const rows = [...new Set((Array.isArray(rowNumbers) ? rowNumbers : []).map(Number))]
      .filter((n) => Number.isInteger(n) && n >= 2)
      .sort((a, b) => a - b);
    if (rows.length === 0) return;
    const ranges = [];
    let start = rows[0];
    let end = rows[0];
    for (let i = 1; i < rows.length; i += 1) {
      const n = rows[i];
      if (n === end + 1) {
        end = n;
      } else {
        ranges.push([start, end]);
        start = n;
        end = n;
      }
    }
    ranges.push([start, end]);
    ranges.reverse();
    const requests = ranges.map(([s, e]) => ({
      deleteDimension: {
        range: {
          sheetId,
          dimension: 'ROWS',
          startIndex: s - 1,
          endIndex: e,
        },
      },
    }));
    await this.api('POST', `/spreadsheets/${encodeURIComponent(this.spreadsheetId)}:batchUpdate`, { requests });
  }
}

function removeSessionRows(map, rowNumbers) {
  const deleted = new Set(rowNumbers.map(Number));
  let removed = 0;
  for (const [hash, session] of [...map]) {
    if (deleted.has(session.rowNumber)) {
      map.delete(hash);
      removed += 1;
      continue;
    }
    let shift = 0;
    for (const r of deleted) if (r < session.rowNumber) shift += 1;
    if (shift > 0) session.rowNumber -= shift;
  }
  return removed;
}

export class GoogleSheetsUserStore {
  constructor({ client, usersTab, sessionsTab, logger = console, now = () => Date.now() } = {}) {
    if (!client) throw new Error('GoogleSheetsUserStore requires a client');
    this.client = client;
    this.usersTab = usersTab || client.usersTab || 'Users';
    this.sessionsTab = sessionsTab || client.sessionsTab || 'Sessions';
    this.logger = logger || console;
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._usersByEmail = new Map();
    this._usersById = new Map();
    this._sessions = new Map();
    this._nextUserId = 1;
    this._initialized = false;
    this._queue = Promise.resolve();
  }

  setClock(now) {
    if (typeof now === 'function') this._now = now;
  }

  _enqueue(fn) {
    const run = this._queue.then(() => fn());
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  _assertInitialized() {
    if (!this._initialized) throw new Error('GoogleSheetsUserStore is not initialized');
  }

  _parseSessions(rows) {
    const map = new Map();
    const list = Array.isArray(rows) ? rows : [];
    for (let i = 0; i < list.length; i += 1) {
      const row = list[i];
      if (!Array.isArray(row)) continue;
      const tokenHash = row[0] === undefined || row[0] === null ? '' : String(row[0]).trim();
      const userId = row[1] === undefined || row[1] === null ? '' : String(row[1]).trim();
      const expiresAt = Number(row[3]);
      if (!tokenHash || !userId || !Number.isFinite(expiresAt)) continue;
      const email = typeof row[2] === 'string' && row[2].trim() !== ''
        ? row[2].trim().toLowerCase()
        : (this._usersById.get(userId)?.email || '');
      map.set(tokenHash, {
        tokenHash,
        userId,
        email,
        expiresAt,
        createdAt: typeof row[4] === 'string' ? row[4] : '',
        rowNumber: i + 2,
      });
    }
    return map;
  }

  async _reloadSessions() {
    const rows = await this.client.getValues(`${this.sessionsTab}!A2:F`);
    this._sessions = this._parseSessions(rows);
  }

  async _deleteRowsAndAdjust(rowNumbers) {
    const rows = [...new Set(rowNumbers.map(Number).filter((n) => Number.isInteger(n) && n >= 2))];
    if (rows.length === 0) return 0;
    await this.client.deleteRows(this.sessionsTab, rows);
    return removeSessionRows(this._sessions, rows);
  }

  _rowNumberFromAppend(resp) {
    const range = resp?.updates?.updatedRange;
    if (typeof range !== 'string') return null;
    const match = /![A-Z]+(\d+)(?::[A-Z]+\d+)?$/.exec(range);
    if (!match) return null;
    const row = Number(match[1]);
    return Number.isInteger(row) && row >= 2 ? row : null;
  }

  async init() {
    return this._enqueue(async () => {
      if (typeof this.client.ensureTabs === 'function') await this.client.ensureTabs();
      const userRows = await this.client.getValues(`${this.usersTab}!A2:E`);
      const usersByEmail = new Map();
      const usersById = new Map();
      let maxId = 0;
      for (const row of Array.isArray(userRows) ? userRows : []) {
        if (!Array.isArray(row)) continue;
        const id = row[0] === undefined || row[0] === null ? '' : String(row[0]).trim();
        const email = typeof row[1] === 'string' ? row[1].trim().toLowerCase() : '';
        const passwordHash = typeof row[2] === 'string' ? row[2] : '';
        if (!id || !email || !passwordHash) continue;
        const user = {
          id,
          email,
          passwordHash,
          createdAt: typeof row[3] === 'string' ? row[3] : '',
          updatedAt: typeof row[4] === 'string' ? row[4] : '',
        };
        usersByEmail.set(email, user);
        usersById.set(id, user);
        const numeric = Number(id);
        if (Number.isInteger(numeric) && numeric > maxId) maxId = numeric;
      }
      this._usersByEmail = usersByEmail;
      this._usersById = usersById;
      this._nextUserId = Math.max(maxId + 1, usersById.size + 1);

      const sessionRows = await this.client.getValues(`${this.sessionsTab}!A2:F`);
      const sessions = this._parseSessions(sessionRows);
      const nowMs = this._now();
      const expiredRows = [...sessions.values()].filter((s) => s.expiresAt <= nowMs).map((s) => s.rowNumber);
      if (expiredRows.length > 0) {
        await this.client.deleteRows(this.sessionsTab, expiredRows);
        removeSessionRows(sessions, expiredRows);
      }
      this._sessions = sessions;
      this._initialized = true;
    });
  }

  async findUserByEmail(email) {
    if (!this._initialized) return null;
    const user = this._usersByEmail.get(String(email).trim().toLowerCase());
    if (!user) return null;
    return { id: user.id, email: user.email, passwordHash: user.passwordHash };
  }

  async findUserById(id) {
    if (!this._initialized) return null;
    const user = this._usersById.get(String(id));
    if (!user) return null;
    return { id: user.id, email: user.email };
  }

  async createUser({ email, passwordHash }) {
    if (typeof email !== 'string' || typeof passwordHash !== 'string') {
      throw new Error('createUser requires email and passwordHash');
    }
    return this._enqueue(async () => {
      this._assertInitialized();
      const normalized = email.trim().toLowerCase();
      if (this._usersByEmail.has(normalized)) {
        const err = new Error('User already exists');
        err.code = '23505';
        throw err;
      }
      const id = String(this._nextUserId);
      const nowIso = new Date(this._now()).toISOString();
      const user = { id, email: normalized, passwordHash, createdAt: nowIso, updatedAt: nowIso };
      await this.client.appendValues(`${this.usersTab}!A:E`, [
        [user.id, user.email, user.passwordHash, user.createdAt, user.updatedAt],
      ]);
      this._usersByEmail.set(user.email, user);
      this._usersById.set(user.id, user);
      this._nextUserId += 1;
      return { id: user.id, email: user.email };
    });
  }

  async createSession({ tokenHash, userId, expiresAt }) {
    const hash = String(tokenHash);
    const uid = String(userId);
    const exp = expiresAt instanceof Date ? expiresAt.getTime() : Number(expiresAt);
    if (!hash || !uid || !Number.isFinite(exp)) {
      throw new Error('createSession requires tokenHash, userId and numeric expiresAt');
    }
    return this._enqueue(async () => {
      this._assertInitialized();
      const nowMs = this._now();
      const expiredRows = [...this._sessions.values()]
        .filter((s) => s.expiresAt <= nowMs)
        .map((s) => s.rowNumber);
      if (expiredRows.length > 0) await this._deleteRowsAndAdjust(expiredRows);
      const existing = this._sessions.get(hash);
      const user = this._usersById.get(uid);
      const email = user ? user.email : (existing?.email || '');
      const nowIso = new Date(nowMs).toISOString();
      const createdAt = existing?.createdAt || nowIso;
      const row = [hash, uid, email, exp, createdAt, nowIso];
      if (existing) {
        await this.client.updateValues(
          `${this.sessionsTab}!A${existing.rowNumber}:F${existing.rowNumber}`,
          [row],
        );
        this._sessions.set(hash, {
          tokenHash: hash,
          userId: uid,
          email,
          expiresAt: exp,
          createdAt,
          rowNumber: existing.rowNumber,
        });
        return;
      }
      const resp = await this.client.appendValues(`${this.sessionsTab}!A:F`, [row]);
      const rowNumber = this._rowNumberFromAppend(resp);
      if (!rowNumber) {
        await this._reloadSessions();
        return;
      }
      this._sessions.set(hash, {
        tokenHash: hash,
        userId: uid,
        email,
        expiresAt: exp,
        createdAt,
        rowNumber,
      });
    });
  }

  async findSession(tokenHash) {
    if (!this._initialized) return null;
    const hash = String(tokenHash);
    const session = this._sessions.get(hash);
    if (!session) return null;
    const format = (sess) => ({
      tokenHash: sess.tokenHash,
      expiresAt: new Date(sess.expiresAt),
      user: { id: sess.userId, email: sess.email },
    });
    if (session.expiresAt > this._now()) return format(session);
    return this._enqueue(async () => {
      this._assertInitialized();
      const current = this._sessions.get(hash);
      if (!current) return null;
      if (current.expiresAt > this._now()) return format(current);
      await this._deleteRowsAndAdjust([current.rowNumber]);
      return null;
    });
  }

  async deleteSession(tokenHash) {
    const hash = String(tokenHash);
    return this._enqueue(async () => {
      this._assertInitialized();
      const session = this._sessions.get(hash);
      if (!session) return;
      await this._deleteRowsAndAdjust([session.rowNumber]);
    });
  }

  async deleteExpiredSessions() {
    return this._enqueue(async () => {
      this._assertInitialized();
      const nowMs = this._now();
      const expiredRows = [...this._sessions.values()]
        .filter((s) => s.expiresAt <= nowMs)
        .map((s) => s.rowNumber);
      if (expiredRows.length === 0) return 0;
      return this._deleteRowsAndAdjust(expiredRows);
    });
  }

  async close() {}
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

/* ------------------------------------------------------------------ */
/* Factory                                                             */
/* ------------------------------------------------------------------ */

export function createAuthService(config, { logger = console } = {}) {
  if (!config || typeof config !== 'object') throw new Error('createAuthService requires config');
  const log = logger || console;
  let store;
  if (config.authBackend === 'google-sheets') {
    const client = new GoogleSheetsClient({
      serviceAccountJson: config.googleServiceAccountJson,
      spreadsheetId: config.googleSheetId,
      usersTab: config.googleSheetUsersTab,
      sessionsTab: config.googleSheetSessionsTab,
      logger: log,
    });
    store = new GoogleSheetsUserStore({
      client,
      usersTab: config.googleSheetUsersTab,
      sessionsTab: config.googleSheetSessionsTab,
      logger: log,
    });
  } else {
    const backend = new FileAuthBackend({ filePath: config.authFile, logger: log });
    store = new JsonUserStore({ backend, logger: log });
  }
  return new AuthService({ store, sessionTtlMs: config.sessionTtlMs, logger: log });
}
