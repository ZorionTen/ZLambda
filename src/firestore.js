import crypto from 'node:crypto';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const REQUEST_TIMEOUT_MS = 15000;
const RETRY_DELAYS_MS = [500, 1500];
const TOKEN_SCOPE = 'https://www.googleapis.com/auth/datastore';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const DEFAULT_API_BASE = 'https://firestore.googleapis.com/v1';

function safeSnippet(value, max = 300) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  return text.slice(0, max);
}

function validateServiceAccount(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid FIREBASE_SERVICE_ACCOUNT_JSON: expected a JSON object');
  }
  for (const field of ['project_id', 'client_email', 'private_key']) {
    if (typeof parsed[field] !== 'string' || parsed[field].trim() === '') {
      throw new Error(`Invalid FIREBASE_SERVICE_ACCOUNT_JSON: missing ${field}`);
    }
  }
  return {
    project_id: parsed.project_id,
    client_email: parsed.client_email,
    private_key: parsed.private_key,
    ...(typeof parsed.token_uri === 'string' && parsed.token_uri.trim() !== ''
      ? { token_uri: parsed.token_uri.trim() }
      : {}),
  };
}

export function parseServiceAccountJson(input) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return validateServiceAccount(input);
  }
  if (typeof input !== 'string' || input.trim() === '') {
    throw new Error('Invalid FIREBASE_SERVICE_ACCOUNT_JSON: expected JSON or base64-encoded JSON');
  }
  const raw = input.trim();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    } catch {
      throw new Error('Invalid FIREBASE_SERVICE_ACCOUNT_JSON: expected JSON or base64-encoded JSON');
    }
  }
  return validateServiceAccount(parsed);
}

export class FirestoreHttpError extends Error {
  constructor(statusCode, firestoreMessage, firestoreStatus, { method, path } = {}) {
    const msg = firestoreMessage || `Firestore request failed (${statusCode})`;
    super(msg);
    this.name = 'FirestoreHttpError';
    this.statusCode = statusCode;
    this.code = firestoreStatus || 'firestore_error';
    this.firestoreStatus = firestoreStatus || '';
    this.firestoreMessage = firestoreMessage || msg;
    this.expose = true;
    this.method = method;
    this.path = path;
  }
}

export function toFirestoreValue(value) {
  if (value === null) return { nullValue: null };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Cannot store non-finite number in Firestore');
    if (Number.isInteger(value) && Number.isSafeInteger(value)) return { integerValue: String(value) };
    return { doubleValue: value };
  }
  if (typeof value === 'bigint') return { integerValue: value.toString() };
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError('Cannot store invalid Date in Firestore');
    return { timestampValue: value.toISOString() };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map((v) => toFirestoreValue(v)) } };
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      return { mapValue: { fields: toFirestoreFields(value) } };
    }
  }
  throw new TypeError(`Unsupported Firestore value type: ${typeof value}`);
}

export function toFirestoreFields(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError('Firestore fields must be a plain object');
  }
  const fields = {};
  for (const [key, value] of Object.entries(obj)) {
    fields[key] = toFirestoreValue(value);
  }
  return fields;
}

export function fromFirestoreValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('booleanValue' in value) return Boolean(value.booleanValue);
  if ('timestampValue' in value) {
    const date = new Date(value.timestampValue);
    return Number.isNaN(date.getTime()) ? value.timestampValue : date;
  }
  if ('arrayValue' in value) {
    const values = Array.isArray(value.arrayValue?.values) ? value.arrayValue.values : [];
    return values.map((v) => fromFirestoreValue(v));
  }
  if ('mapValue' in value) return fromFirestoreFields(value.mapValue?.fields);
  if ('referenceValue' in value) return value.referenceValue;
  if ('bytesValue' in value) return value.bytesValue;
  if ('geoPointValue' in value) return value.geoPointValue;
  return null;
}

export function fromFirestoreFields(fields) {
  if (!fields || typeof fields !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = fromFirestoreValue(value);
  }
  return out;
}

export function fromFirestoreDocument(doc) {
  if (!doc || typeof doc !== 'object' || typeof doc.name !== 'string') {
    throw new TypeError('Invalid Firestore document');
  }
  const parts = doc.name.split('/');
  const id = parts[parts.length - 1] || '';
  return {
    name: doc.name,
    id,
    fields: fromFirestoreFields(doc.fields),
    createTime: doc.createTime ?? null,
    updateTime: doc.updateTime ?? null,
  };
}

export class FirestoreClient {
  constructor({
    serviceAccountJson,
    projectId,
    databaseId = '(default)',
    logger = console,
    fetchImpl = globalThis.fetch,
    tokenUri,
    apiBase = DEFAULT_API_BASE,
    onRequest = null,
  } = {}) {
    if (typeof projectId !== 'string' || projectId.trim() === '') {
      throw new Error('FirestoreClient requires projectId');
    }
    if (typeof databaseId !== 'string' || databaseId.trim() === '') {
      throw new Error('FirestoreClient requires databaseId');
    }
    if (typeof fetchImpl !== 'function') {
      throw new Error('FirestoreClient requires a fetch implementation');
    }
    const creds = parseServiceAccountJson(serviceAccountJson);
    this.projectId = projectId.trim();
    this.databaseId = databaseId.trim();
    this.clientEmail = creds.client_email;
    this.privateKey = creds.private_key;
    this.tokenUri = tokenUri || creds.token_uri || DEFAULT_TOKEN_URI;
    this.logger = logger || console;
    this.fetchImpl = fetchImpl;
    this.onRequest = typeof onRequest === 'function' ? onRequest : null;
    this.apiBase = String(apiBase).replace(/\/+$/, '');
    this.dbBase = `${this.apiBase}/projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}`;
    this.docsBase = `${this.dbBase}/documents`;
    this._accessToken = null;
    this._tokenExpiresAt = 0;
  }

  encodePath(relativePath) {
    if (typeof relativePath !== 'string') throw new TypeError('Firestore path must be a string');
    const trimmed = relativePath.replace(/^\/+|\/+$/g, '');
    if (trimmed === '') throw new Error('Firestore path must not be empty');
    return trimmed.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  }

  docName(relativePath) {
    return `${this.docsBase}/${this.encodePath(relativePath)}`;
  }

  collectionUrl(relativePath) {
    return `${this.docsBase}/${this.encodePath(relativePath)}`;
  }

  docUrl(relativePath) {
    return this.docName(relativePath);
  }

  _buildAssertion() {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claims = {
      iss: this.clientEmail,
      scope: TOKEN_SCOPE,
      aud: this.tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    };
    const encode = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    const unsigned = `${encode(header)}.${encode(claims)}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    return `${unsigned}.${signer.sign(this.privateKey).toString('base64url')}`;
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      throw new Error(`Google OAuth token request failed: ${err?.message || err}`);
    }
    if (!res.ok) {
      throw new Error(`Google OAuth token request failed (${res.status}): ${safeSnippet(text)}`);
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

  _resolveUrl(urlOrPath) {
    if (/^https?:\/\//.test(urlOrPath)) return urlOrPath;
    if (urlOrPath.startsWith('/')) return `${this.apiBase}${urlOrPath}`;
    return `${this.apiBase}/${urlOrPath}`;
  }

  _requestKind(method, pathLabel) {
    if (method === 'GET') return 'read';
    if (method === 'POST' && (pathLabel.endsWith(':runQuery') || pathLabel.endsWith(':listCollectionIds'))) {
      return 'read';
    }
    return 'write';
  }

  _notifyRequest(kind, ok, latencyMs) {
    if (!this.onRequest) return;
    try {
      this.onRequest({ kind, ok, latencyMs });
    } catch {
      // telemetry callbacks must never break Firestore requests
    }
  }

  async request(method, urlOrPathOrUrl, body, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const url = this._resolveUrl(urlOrPathOrUrl);
    let pathLabel = 'request';
    try {
      pathLabel = new URL(url).pathname;
    } catch {
      // keep fallback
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
      const kind = this._requestKind(method, pathLabel);
      const startedMs = Date.now();
      let res;
      let text;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        text = await res.text();
      } catch (err) {
        this._notifyRequest(kind, false, Date.now() - startedMs);
        if (attempt < RETRY_DELAYS_MS.length) {
          await sleep(RETRY_DELAYS_MS[attempt] ?? 1500);
          attempt += 1;
          continue;
        }
        throw new Error(`Firestore ${method} ${pathLabel} request failed: ${err?.message || err}`);
      }
      this._notifyRequest(kind, res.ok, Date.now() - startedMs);
      if (res.status === 401 && !authRetried) {
        authRetried = true;
        this._accessToken = null;
        this._tokenExpiresAt = 0;
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt] ?? 1500);
        attempt += 1;
        continue;
      }
      if (!res.ok) {
        let firestoreMessage = '';
        let firestoreStatus = '';
        try {
          const parsed = text ? JSON.parse(text) : null;
          if (parsed && typeof parsed.error === 'object' && parsed.error) {
            firestoreMessage = typeof parsed.error.message === 'string' ? parsed.error.message : '';
            firestoreStatus = typeof parsed.error.status === 'string' ? parsed.error.status : '';
          }
        } catch {
          // non-JSON error body
        }
        const message = firestoreMessage || safeSnippet(text);
        throw new FirestoreHttpError(
          res.status,
          `Firestore ${method} ${pathLabel} failed (${res.status}${firestoreStatus ? ` ${firestoreStatus}` : ''}): ${safeSnippet(message)}`,
          firestoreStatus,
          { method, path: pathLabel },
        );
      }
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
  }

  async getDocument(relativePath) {
    try {
      const data = await this.request('GET', this.docUrl(relativePath));
      return fromFirestoreDocument(data);
    } catch (err) {
      if (err instanceof FirestoreHttpError && err.statusCode === 404) return null;
      throw err;
    }
  }

  async setDocument(relativePath, fields) {
    const data = await this.request('PATCH', this.docUrl(relativePath), {
      fields: toFirestoreFields(fields),
    });
    return fromFirestoreDocument(data);
  }

  async createDocument(collectionPath, fields, { docId } = {}) {
    let url = this.collectionUrl(collectionPath);
    if (docId !== undefined && docId !== null) {
      url += `?documentId=${encodeURIComponent(String(docId))}`;
    }
    const data = await this.request('POST', url, {
      fields: toFirestoreFields(fields),
    });
    return fromFirestoreDocument(data);
  }

  async updateDocument(relativePath, fields, { updateMask = [], exists, updateTime } = {}) {
    const params = [];
    for (const fieldPath of Array.isArray(updateMask) ? updateMask : []) {
      params.push(`updateMask.fieldPaths=${encodeURIComponent(fieldPath)}`);
    }
    if (exists !== undefined && exists !== null) {
      params.push(`currentDocument.exists=${exists ? 'true' : 'false'}`);
    }
    if (updateTime) {
      params.push(`currentDocument.updateTime=${encodeURIComponent(updateTime)}`);
    }
    const url = params.length > 0 ? `${this.docUrl(relativePath)}?${params.join('&')}` : this.docUrl(relativePath);
    const data = await this.request('PATCH', url, {
      fields: toFirestoreFields(fields),
    });
    return fromFirestoreDocument(data);
  }

  async deleteDocument(relativePath) {
    try {
      await this.request('DELETE', this.docUrl(relativePath));
      return true;
    } catch (err) {
      if (err instanceof FirestoreHttpError && err.statusCode === 404) return false;
      throw err;
    }
  }

  async listDocuments(collectionPath, { pageSize = 300, pageToken = '', showMissing = false } = {}) {
    const params = [`pageSize=${encodeURIComponent(String(pageSize))}`];
    if (pageToken) params.push(`pageToken=${encodeURIComponent(String(pageToken))}`);
    if (showMissing) params.push('showMissing=true');
    const url = `${this.collectionUrl(collectionPath)}?${params.join('&')}`;
    const data = await this.request('GET', url);
    const docs = Array.isArray(data?.documents) ? data.documents.map(fromFirestoreDocument) : [];
    return { documents: docs, nextPageToken: data?.nextPageToken || null };
  }

  async runQuery(structuredQuery) {
    const data = await this.request('POST', `${this.dbBase}/documents:runQuery`, { structuredQuery });
    if (!Array.isArray(data)) return [];
    const docs = [];
    for (const row of data) {
      if (row && row.document) docs.push(fromFirestoreDocument(row.document));
    }
    return docs;
  }

  async commit(writes) {
    if (!Array.isArray(writes)) throw new TypeError('commit writes must be an array');
    if (writes.length === 0) return { writeResults: [] };
    // REST Document.name values are resource names, not URLs. Callers may pass
    // docName() URLs, so normalize those to projects/.../documents/... names.
    const urlPrefix = `${this.docsBase}/`;
    const resourcePrefix = `projects/${this.projectId}/databases/${this.databaseId}/documents/`;
    const toResourceName = (name) => {
      if (typeof name !== 'string' || !name.startsWith(urlPrefix)) return name;
      const relative = name.slice(urlPrefix.length).split('/').map(decodeURIComponent).join('/');
      return `${resourcePrefix}${relative}`;
    };
    const normalized = writes.map((write) => {
      if (!write || typeof write !== 'object') return write;
      const out = { ...write };
      if (out.update && typeof out.update === 'object' && typeof out.update.name === 'string') {
        out.update = { ...out.update, name: toResourceName(out.update.name) };
      }
      if (typeof out.delete === 'string') out.delete = toResourceName(out.delete);
      return out;
    });
    return this.request('POST', `${this.dbBase}/documents:commit`, { writes: normalized });
  }

  async commitAll(writes) {
    if (!Array.isArray(writes)) throw new TypeError('commitAll writes must be an array');
    const results = [];
    for (let i = 0; i < writes.length; i += 500) {
      const chunk = writes.slice(i, i + 500);
      const res = await this.commit(chunk);
      if (Array.isArray(res?.writeResults)) results.push(...res.writeResults);
    }
    return results;
  }

  async listCollectionIds({ pageSize = 300, pageToken = '' } = {}) {
    const body = { pageSize };
    if (pageToken) body.pageToken = pageToken;
    const data = await this.request('POST', `${this.dbBase}/documents:listCollectionIds`, body);
    return {
      collectionIds: Array.isArray(data?.collectionIds) ? data.collectionIds : [],
      nextPageToken: data?.nextPageToken || null,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Firestore-backed auth store                                         */
/* ------------------------------------------------------------------ */

export class FirestoreUserStore {
  constructor({
    firestore,
    logger = console,
    now = () => Date.now(),
    usersCollection = 'zlambda_auth_users',
    sessionsCollection = 'zlambda_auth_sessions',
  } = {}) {
    if (!firestore) throw new Error('FirestoreUserStore requires a firestore client');
    this.firestore = firestore;
    this.logger = logger || console;
    this._now = typeof now === 'function' ? now : () => Date.now();
    this.usersCollection = usersCollection;
    this.sessionsCollection = sessionsCollection;
  }

  setClock(now) {
    if (typeof now === 'function') this._now = now;
  }

  async init() {}

  _normalize(email) {
    return String(email).trim().toLowerCase();
  }

  async findUserByEmail(email) {
    const key = this._normalize(email);
    if (!key) return null;
    const doc = await this.firestore.getDocument(`${this.usersCollection}/${key}`);
    if (!doc) return null;
    const fields = doc.fields || {};
    if (typeof fields.passwordHash !== 'string') return null;
    return {
      id: typeof fields.id === 'string' && fields.id !== '' ? fields.id : key,
      email: typeof fields.email === 'string' && fields.email !== '' ? fields.email : key,
      passwordHash: fields.passwordHash,
    };
  }

  async findUserById(id) {
    const user = await this.findUserByEmail(id);
    if (!user) return null;
    return { id: user.id, email: user.email };
  }

  async createUser({ email, passwordHash }) {
    if (typeof email !== 'string' || typeof passwordHash !== 'string') {
      throw new Error('createUser requires email and passwordHash');
    }
    const key = this._normalize(email);
    try {
      await this.firestore.createDocument(
        this.usersCollection,
        {
          id: key,
          email: key,
          passwordHash,
          createdAt: new Date(this._now()).toISOString(),
        },
        { docId: key },
      );
      return { id: key, email: key };
    } catch (err) {
      if (err && (err.statusCode === 409 || err.code === 'ALREADY_EXISTS')) {
        const dup = new Error('User already exists');
        dup.code = '23505';
        throw dup;
      }
      throw err;
    }
  }

  async createSession({ tokenHash, userId, expiresAt }) {
    const hash = String(tokenHash);
    const uid = String(userId);
    const exp = expiresAt instanceof Date ? expiresAt.getTime() : Number(expiresAt);
    if (!hash || !uid || !Number.isFinite(exp)) {
      throw new Error('createSession requires tokenHash, userId and numeric expiresAt');
    }
    await this.firestore.setDocument(`${this.sessionsCollection}/${hash}`, {
      tokenHash: hash,
      userId: uid,
      email: uid,
      expiresAt: exp,
      createdAt: new Date(this._now()).toISOString(),
    });
  }

  async findSession(tokenHash) {
    const hash = String(tokenHash);
    if (!hash) return null;
    const doc = await this.firestore.getDocument(`${this.sessionsCollection}/${hash}`);
    if (!doc) return null;
    const fields = doc.fields || {};
    const expiresAt = Number(fields.expiresAt);
    if (!Number.isFinite(expiresAt)) return null;
    if (expiresAt <= this._now()) {
      try {
        await this.firestore.deleteDocument(`${this.sessionsCollection}/${hash}`);
      } catch {
        // best effort cleanup
      }
      return null;
    }
    return {
      tokenHash: hash,
      expiresAt: new Date(expiresAt),
      user: {
        id: String(fields.userId ?? fields.email ?? ''),
        email: String(fields.email ?? fields.userId ?? ''),
      },
    };
  }

  async deleteSession(tokenHash) {
    const hash = String(tokenHash);
    if (!hash) return;
    await this.firestore.deleteDocument(`${this.sessionsCollection}/${hash}`);
  }

  async deleteExpiredSessions() {
    const nowMs = this._now();
    const docs = await this.firestore.runQuery({
      from: [{ collectionId: this.sessionsCollection }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'expiresAt' },
          op: 'LESS_THAN_OR_EQUAL',
          value: { integerValue: String(nowMs) },
        },
      },
      limit: 500,
    });
    if (!Array.isArray(docs) || docs.length === 0) return 0;
    const writes = docs.map((doc) => ({ delete: doc.name }));
    await this.firestore.commitAll(writes);
    return docs.length;
  }

  async close() {}
}

export function createFirestoreClient(config, { logger = console, fetchImpl, onRequest } = {}) {
  if (!config || typeof config !== 'object') throw new Error('createFirestoreClient requires config');
  if (typeof config.firebaseProjectId !== 'string' || config.firebaseProjectId.trim() === '') {
    throw new Error('FIREBASE_PROJECT_ID is required');
  }
  if (typeof config.firebaseServiceAccountJson !== 'string' || config.firebaseServiceAccountJson.trim() === '') {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is required');
  }
  return new FirestoreClient({
    serviceAccountJson: config.firebaseServiceAccountJson,
    projectId: config.firebaseProjectId,
    databaseId: config.firestoreDatabaseId || '(default)',
    logger,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(onRequest ? { onRequest } : {}),
  });
}
