import crypto from 'node:crypto';
import { AppError, ConflictError, NotFoundError, ValidationError } from './errors.js';
import { createFirestoreClient, toFirestoreValue, toFirestoreFields, FirestoreHttpError } from './firestore.js';
import { DbTelemetry } from './db-telemetry.js';

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const TABLE_RE = /^[a-z][a-z0-9_]{0,47}$/;
const COLUMN_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const META_COLLECTION = 'zlambda_databases';

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateSlug(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    throw new ValidationError('slug must match ^[a-z0-9][a-z0-9_-]{0,47}$');
  }
  return slug;
}

function validateName(name) {
  if (typeof name !== 'string') throw new ValidationError('name is required and must be a string');
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 80) {
    throw new ValidationError('name must be between 1 and 80 characters');
  }
  if (CONTROL_CHARS.test(trimmed)) throw new ValidationError('name must not contain control characters');
  return trimmed;
}

function deriveSlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

function validateTableName(table) {
  if (typeof table !== 'string' || !TABLE_RE.test(table)) {
    throw new ValidationError('table name must match ^[a-z][a-z0-9_]{0,47}$');
  }
  return table;
}

function validateColumnName(name) {
  if (typeof name !== 'string' || !COLUMN_RE.test(name) || name.startsWith('_')) {
    throw new ValidationError('column names must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$ and must not start with "_"');
  }
  return name;
}

function validateColumns(columns) {
  if (columns === undefined || columns === null) return [];
  if (!Array.isArray(columns) || columns.length > 64) {
    throw new ValidationError('columns must be an array of at most 64 column definitions');
  }
  const seen = new Set();
  const out = [];
  for (const col of columns) {
    if (!isPlainObject(col)) throw new ValidationError('each column must be an object like { "name": "id", "type": "TEXT" }');
    const name = validateColumnName(col.name);
    if (seen.has(name)) throw new ValidationError(`duplicate column name: ${name}`);
    seen.add(name);
    const entry = { name };
    if (col.type !== undefined) {
      if (typeof col.type !== 'string' || col.type.trim() === '' || col.type.trim().length > 32) {
        throw new ValidationError('column type must be a short non-empty string');
      }
      entry.type = col.type.trim();
    }
    out.push(entry);
  }
  return out;
}

function generateApiKey(slug) {
  return `zdb_${slug}.${crypto.randomBytes(24).toString('base64url')}`;
}

export function parseApiKey(apiKey) {
  if (typeof apiKey !== 'string' || apiKey.length > 300) return null;
  const match = /^zdb_([a-z0-9][a-z0-9_-]{0,47})\.([A-Za-z0-9_-]{16,128})$/.exec(apiKey);
  if (!match) return null;
  return { slug: match[1] };
}

function rowDocId() {
  return crypto.randomBytes(12).toString('hex');
}

function validateRowId(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > 1500 || id.includes('/') || id === '.' || id === '..' || /^__.*__$/.test(id)) {
    throw new ValidationError('row id is invalid');
  }
  return id;
}

function wrapFirestoreError(err, action) {
  if (err instanceof AppError) return err;
  if (err instanceof FirestoreHttpError) {
    const status = err.statusCode;
    const message = err.firestoreMessage || err.message || 'Firestore request failed';
    if (status === 404) return new NotFoundError(message);
    if (status === 409) return new ConflictError(message);
    return new AppError(`${action}: ${message}`, { statusCode: 502, code: 'firestore_error' });
  }
  return new AppError(`${action}: ${err?.message || err}`, { statusCode: 502, code: 'firestore_error' });
}

export class DatabaseManager {
  constructor({ config, firestore, logger = console, telemetry = null, now = () => Date.now() } = {}) {
    if (!config || typeof config !== 'object') throw new Error('DatabaseManager requires config');
    this.config = config;
    this.logger = logger || console;
    this._now = typeof now === 'function' ? now : () => Date.now();
    const rawTtl = Number(config.dbCacheTtlMs);
    this._cacheTtlMs = config.dbCacheTtlMs !== undefined && Number.isFinite(rawTtl) && rawTtl >= 0
      ? Math.floor(rawTtl)
      : 15000;
    const rawMax = Number(config.dbCacheMaxEntries);
    this._cacheMaxEntries = config.dbCacheMaxEntries !== undefined && Number.isInteger(rawMax) && rawMax > 0
      ? rawMax
      : 500;
    this._cache = new Map();
    this.telemetry = telemetry || new DbTelemetry({
      ttlMs: this._cacheTtlMs,
      maxEntries: this._cacheMaxEntries,
      now: this._now,
    });
    this.firestore = firestore || createFirestoreClient(config, { logger: this.logger });
  }

  getTelemetry() {
    return this.telemetry.snapshot();
  }

  _clone(value) {
    return value === undefined ? undefined : structuredClone(value);
  }

  _cacheGet(key) {
    if (this._cacheTtlMs <= 0) {
      this.telemetry.recordCacheMiss();
      return undefined;
    }
    const entry = this._cache.get(key);
    if (!entry) {
      this.telemetry.recordCacheMiss();
      return undefined;
    }
    if (entry.expiresAt <= this._now()) {
      this._cache.delete(key);
      this.telemetry.setCacheEntries(this._cache.size);
      this.telemetry.recordCacheMiss();
      return undefined;
    }
    // Refresh recency (LRU-ish).
    this._cache.delete(key);
    this._cache.set(key, entry);
    this.telemetry.recordCacheHit();
    return this._clone(entry.value);
  }

  _cacheSet(key, value) {
    if (this._cacheTtlMs <= 0) return;
    if (this._cache.has(key)) this._cache.delete(key);
    while (this._cache.size >= this._cacheMaxEntries) {
      const oldest = this._cache.keys().next();
      if (oldest.done) break;
      this._cache.delete(oldest.value);
    }
    this._cache.set(key, {
      value: this._clone(value),
      expiresAt: this._now() + this._cacheTtlMs,
    });
    this.telemetry.setCacheEntries(this._cache.size);
  }

  _cacheInvalidate(key) {
    if (this._cache.delete(key)) this.telemetry.setCacheEntries(this._cache.size);
  }

  _cacheInvalidatePrefix(prefix) {
    let removed = 0;
    for (const key of [...this._cache.keys()]) {
      if (key.startsWith(prefix)) {
        this._cache.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) this.telemetry.setCacheEntries(this._cache.size);
  }

  async init() {}

  async close() {}

  _dataCollection(slug, table) {
    return `zdb_${slug}__${table}`;
  }

  async _getMeta(slug) {
    try {
      return await this.firestore.getDocument(`${META_COLLECTION}/${slug}`);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to read database');
    }
  }

  async _requireMeta(slug) {
    validateSlug(slug);
    const cacheKey = `dbmeta:${slug}`;
    const cached = this._cacheGet(cacheKey);
    if (cached !== undefined) return cached;
    const meta = await this._getMeta(slug);
    if (!meta) throw new NotFoundError(`Database not found: ${slug}`);
    this._cacheSet(cacheKey, meta);
    return this._clone(meta);
  }

  async _getTableMeta(slug, table) {
    try {
      return await this.firestore.getDocument(`${META_COLLECTION}/${slug}/tables/${table}`);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to read table metadata');
    }
  }

  async _requireTable(slug, table) {
    validateSlug(slug);
    validateTableName(table);
    const cacheKey = `tablemeta:${slug}:${table}`;
    const cached = this._cacheGet(cacheKey);
    if (cached !== undefined) return cached;
    await this._requireMeta(slug);
    const meta = await this._getTableMeta(slug, table);
    if (!meta) throw new NotFoundError(`Table not found: ${table}`);
    this._cacheSet(cacheKey, meta);
    return this._clone(meta);
  }

  async _listAll(collectionPath) {
    const all = [];
    let pageToken = '';
    try {
      for (;;) {
        const res = await this.firestore.listDocuments(collectionPath, { pageSize: 300, pageToken });
        all.push(...(res.documents || []));
        if (!res.nextPageToken) break;
        pageToken = res.nextPageToken;
      }
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to list documents');
    }
    return all;
  }

  _tableColumns(tableMeta) {
    const cols = tableMeta?.fields?.columns;
    if (!Array.isArray(cols)) return [];
    return cols
      .filter((c) => c && typeof c.name === 'string')
      .map((c) => ({ name: c.name, ...(typeof c.type === 'string' ? { type: c.type } : {}) }));
  }

  _validateRow(row, columns, label = 'row') {
    if (!isPlainObject(row)) throw new ValidationError(`${label} must be a plain object`);
    const colSet = new Set(columns.map((c) => c.name));
    const keys = Object.keys(row);
    for (const key of keys) {
      validateColumnName(key);
      if (columns.length > 0 && !colSet.has(key)) {
        throw new ValidationError(`Unknown column "${key}" for table`);
      }
    }
    try {
      for (const value of Object.values(row)) toFirestoreValue(value);
    } catch (err) {
      throw new ValidationError(`Invalid value in ${label}: ${err?.message || err}`);
    }
    return row;
  }

  _validateWhere(where, columns, label = 'where') {
    if (!isPlainObject(where) || Object.keys(where).length === 0) {
      throw new ValidationError(`${label} must be a non-empty plain object`);
    }
    const colSet = new Set(columns.map((c) => c.name));
    const out = {};
    for (const [key, value] of Object.entries(where)) {
      validateColumnName(key);
      if (columns.length > 0 && !colSet.has(key)) {
        throw new ValidationError(`${label}: unknown column "${key}"`);
      }
      try {
        toFirestoreValue(value);
      } catch (err) {
        throw new ValidationError(`${label}: invalid value for "${key}": ${err?.message || err}`);
      }
      out[key] = value;
    }
    return out;
  }

  _validateRowsInput(rowsInput, columns) {
    let rows;
    if (isPlainObject(rowsInput)) rows = [rowsInput];
    else if (Array.isArray(rowsInput)) rows = rowsInput;
    else throw new ValidationError('rows must be a plain object or a non-empty array of plain objects');
    if (rows.length === 0 || rows.length > 500) {
      throw new ValidationError('rows must contain between 1 and 500 objects');
    }
    for (const row of rows) this._validateRow(row, columns);
    return rows;
  }

  _buildStructuredQuery(slug, table, {
    where,
    orderBy,
    order = 'asc',
    limit = 100,
    offset = 0,
  }, columns) {
    const collectionId = this._dataCollection(slug, table);
    const structuredQuery = {
      from: [{ collectionId }],
    };
    if (where && Object.keys(where).length > 0) {
      const filters = Object.entries(where).map(([fieldPath, value]) => ({
        fieldFilter: {
          field: { fieldPath },
          op: 'EQUAL',
          value: toFirestoreValue(value),
        },
      }));
      structuredQuery.where = filters.length === 1
        ? filters[0]
        : { compositeFilter: { op: 'AND', filters } };
    }
    if (orderBy !== undefined && orderBy !== null && orderBy !== '') {
      validateColumnName(orderBy);
      if (columns.length > 0 && !columns.some((c) => c.name === orderBy)) {
        throw new ValidationError(`Unknown orderBy column: ${orderBy}`);
      }
      const dir = String(order).toLowerCase();
      if (dir !== 'asc' && dir !== 'desc') throw new ValidationError('order must be "asc" or "desc"');
      structuredQuery.orderBy = [{
        field: { fieldPath: orderBy },
        direction: dir === 'desc' ? 'DESCENDING' : 'ASCENDING',
      }];
    }
    if (!Number.isInteger(limit) || limit < 0 || limit > 1000) {
      throw new ValidationError('limit must be an integer between 0 and 1000');
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new ValidationError('offset must be an integer >= 0');
    }
    if (offset > 0) structuredQuery.offset = offset;
    structuredQuery.limit = limit;
    return structuredQuery;
  }

  _docToRow(doc) {
    return { _id: doc.id, ...doc.fields };
  }

  async createDatabase({ name, slug } = {}) {
    const cleanName = validateName(name);
    let cleanSlug = slug;
    if (cleanSlug === undefined || cleanSlug === null || String(cleanSlug).trim() === '') {
      cleanSlug = deriveSlug(cleanName);
    }
    validateSlug(cleanSlug);
    const existing = await this._getMeta(cleanSlug);
    if (existing) throw new ConflictError(`Database already exists: ${cleanSlug}`);
    const apiKey = generateApiKey(cleanSlug);
    const now = new Date().toISOString();
    const fields = {
      slug: cleanSlug,
      name: cleanName,
      apiKeyHash: sha256Hex(apiKey),
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.firestore.setDocument(`${META_COLLECTION}/${cleanSlug}`, fields);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to create database');
    }
    this._cacheInvalidate('databases');
    this._cacheInvalidate(`dbmeta:${cleanSlug}`);
    return {
      database: {
        slug: cleanSlug,
        name: cleanName,
        apiKey,
        createdAt: now,
        urls: { api: '/db/v1', publicUrlBase: '/db/v1' },
      },
    };
  }

  async listDatabases() {
    const cacheKey = 'databases';
    const cached = this._cacheGet(cacheKey);
    if (cached !== undefined) return cached;
    const docs = await this._listAll(META_COLLECTION);
    const databases = docs.map((doc) => ({
      slug: typeof doc.fields.slug === 'string' && doc.fields.slug ? doc.fields.slug : doc.id,
      name: typeof doc.fields.name === 'string' && doc.fields.name ? doc.fields.name : doc.id,
      createdAt: doc.fields.createdAt || null,
      updatedAt: doc.fields.updatedAt || null,
    })).sort((a, b) => a.slug.localeCompare(b.slug));
    const result = { databases };
    this._cacheSet(cacheKey, result);
    return this._clone(result);
  }

  async deleteDatabase(slug) {
    validateSlug(slug);
    const meta = await this._requireMeta(slug);
    const tables = await this._listAll(`${META_COLLECTION}/${slug}/tables`);
    for (const tableDoc of tables) {
      const tableName = typeof tableDoc.fields.name === 'string' && tableDoc.fields.name ? tableDoc.fields.name : tableDoc.id;
      await this.dropTable(slug, tableName, { ifExists: true });
    }
    try {
      await this.firestore.deleteDocument(`${META_COLLECTION}/${slug}`);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to delete database');
    }
    this._cacheInvalidate('databases');
    this._cacheInvalidate(`dbmeta:${slug}`);
    this._cacheInvalidate(`tables:${slug}`);
    this._cacheInvalidatePrefix(`tablemeta:${slug}:`);
    this._cacheInvalidatePrefix(`rows:${slug}:`);
    this._cacheInvalidatePrefix(`row:${slug}:`);
    return { deleted: true, slug: meta.fields.slug || slug };
  }

  async rotateApiKey(slug) {
    validateSlug(slug);
    // Always read fresh metadata (bypassing the read cache) before merging/rewriting
    // so rotation never resurrects stale fields from a cached meta document.
    const meta = await this._getMeta(slug);
    if (!meta) throw new NotFoundError(`Database not found: ${slug}`);
    const apiKey = generateApiKey(slug);
    const now = new Date().toISOString();
    try {
      await this.firestore.setDocument(`${META_COLLECTION}/${slug}`, {
        ...meta.fields,
        slug,
        apiKeyHash: sha256Hex(apiKey),
        updatedAt: now,
      });
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to rotate API key');
    }
    this._cacheInvalidate(`dbmeta:${slug}`);
    this._cacheInvalidate('databases');
    return { slug, apiKey };
  }

  async authenticateApiKey(apiKey) {
    const parsed = parseApiKey(apiKey);
    if (!parsed) return null;
    const meta = await this._getMeta(parsed.slug);
    if (!meta) return null;
    const stored = meta.fields?.apiKeyHash;
    if (typeof stored !== 'string') return null;
    return safeEqualHex(sha256Hex(apiKey), stored) ? { slug: parsed.slug } : null;
  }

  async listTables(slug) {
    validateSlug(slug);
    const cacheKey = `tables:${slug}`;
    const cached = this._cacheGet(cacheKey);
    if (cached !== undefined) return cached;
    await this._requireMeta(slug);
    const docs = await this._listAll(`${META_COLLECTION}/${slug}/tables`);
    const tables = docs.map((doc) => {
      const metaLike = { fields: doc.fields };
      return {
        name: typeof doc.fields.name === 'string' && doc.fields.name ? doc.fields.name : doc.id,
        columns: this._tableColumns(metaLike),
        createdAt: doc.fields.createdAt || null,
        updatedAt: doc.fields.updatedAt || null,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
    const result = { tables };
    this._cacheSet(cacheKey, result);
    return this._clone(result);
  }

  async createTable(slug, { name, columns } = {}) {
    validateSlug(slug);
    const tableName = validateTableName(name);
    const cols = validateColumns(columns);
    await this._requireMeta(slug);
    const existing = await this._getTableMeta(slug, tableName);
    if (existing) throw new ConflictError(`Table already exists: ${tableName}`);
    const now = new Date().toISOString();
    const table = {
      name: tableName,
      columns: cols,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.firestore.setDocument(`${META_COLLECTION}/${slug}/tables/${tableName}`, table);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to create table');
    }
    this._cacheInvalidate(`tables:${slug}`);
    this._cacheInvalidate(`tablemeta:${slug}:${tableName}`);
    this._cacheInvalidatePrefix(`rows:${slug}:${tableName}:`);
    this._cacheInvalidatePrefix(`row:${slug}:${tableName}:`);
    return { table };
  }

  async dropTable(slug, table, { ifExists = false } = {}) {
    validateSlug(slug);
    const tableName = validateTableName(table);
    await this._requireMeta(slug);
    const meta = await this._getTableMeta(slug, tableName);
    if (!meta) {
      if (ifExists) return { dropped: false, table: tableName };
      throw new NotFoundError(`Table not found: ${tableName}`);
    }
    const docs = await this._listAll(this._dataCollection(slug, tableName));
    if (docs.length > 0) {
      try {
        await this.firestore.commitAll(docs.map((doc) => ({ delete: doc.name })));
      } catch (err) {
        throw wrapFirestoreError(err, 'Failed to drop table rows');
      }
    }
    try {
      await this.firestore.deleteDocument(`${META_COLLECTION}/${slug}/tables/${tableName}`);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to delete table metadata');
    }
    this._cacheInvalidate(`tables:${slug}`);
    this._cacheInvalidate(`tablemeta:${slug}:${tableName}`);
    this._cacheInvalidatePrefix(`rows:${slug}:${tableName}:`);
    this._cacheInvalidatePrefix(`row:${slug}:${tableName}:`);
    return { dropped: true, table: tableName };
  }

  async insertRows(slug, table, rowsInput) {
    validateSlug(slug);
    const tableName = validateTableName(table);
    const tableMeta = await this._requireTable(slug, tableName);
    const columns = this._tableColumns(tableMeta);
    const rows = this._validateRowsInput(rowsInput, columns);
    const collection = this._dataCollection(slug, tableName);
    const ids = rows.map(() => rowDocId());
    const writes = rows.map((row, i) => ({
      update: {
        name: this.firestore.docName(`${collection}/${ids[i]}`),
        fields: toFirestoreFields(row),
      },
      currentDocument: { exists: false },
    }));
    try {
      await this.firestore.commitAll(writes);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to insert rows');
    }
    this._invalidateRowCache(slug, tableName);
    return { inserted: rows.length, ids };
  }

  _invalidateRowCache(slug, table) {
    this._cacheInvalidatePrefix(`rows:${slug}:${table}:`);
    this._cacheInvalidatePrefix(`row:${slug}:${table}:`);
  }

  _rowsCacheKey(slug, table, { where, orderBy, order, limit, offset }) {
    let sortedWhere = null;
    if (where) {
      sortedWhere = {};
      for (const key of Object.keys(where).sort()) {
        Object.defineProperty(sortedWhere, key, {
          value: where[key],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    const canonical = JSON.stringify({
      where: sortedWhere,
      orderBy: orderBy === undefined || orderBy === null || orderBy === '' ? null : String(orderBy),
      order: String(order).toLowerCase(),
      limit,
      offset,
    });
    return `rows:${slug}:${table}:${canonical}`;
  }

  async listRows(slug, table, { where, orderBy, order = 'asc', limit = 100, offset = 0 } = {}) {
    validateSlug(slug);
    const tableName = validateTableName(table);
    const tableMeta = await this._requireTable(slug, tableName);
    const columns = this._tableColumns(tableMeta);
    let cleanWhere;
    if (where !== undefined && where !== null) {
      if (!isPlainObject(where)) throw new ValidationError('where must be a plain object');
      if (Object.keys(where).length > 0) cleanWhere = this._validateWhere(where, columns);
    }
    const structuredQuery = this._buildStructuredQuery(
      slug,
      tableName,
      { where: cleanWhere, orderBy, order, limit, offset },
      columns,
    );
    const cacheKey = this._rowsCacheKey(slug, tableName, {
      where: cleanWhere,
      orderBy,
      order,
      limit,
      offset,
    });
    const cached = this._cacheGet(cacheKey);
    if (cached !== undefined) return cached;
    let docs;
    try {
      docs = await this.firestore.runQuery(structuredQuery);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to list rows');
    }
    const result = { rows: docs.map((doc) => this._docToRow(doc)), limit, offset };
    this._cacheSet(cacheKey, result);
    return this._clone(result);
  }

  async runStructuredQuery(slug, table, opts = {}) {
    return this.listRows(slug, table, opts);
  }

  async getRow(slug, table, id) {
    validateSlug(slug);
    const tableName = validateTableName(table);
    const rowId = validateRowId(String(id));
    await this._requireTable(slug, tableName);
    const cacheKey = `row:${slug}:${tableName}:${rowId}`;
    const cached = this._cacheGet(cacheKey);
    if (cached !== undefined) return cached;
    let doc;
    try {
      doc = await this.firestore.getDocument(`${this._dataCollection(slug, tableName)}/${rowId}`);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to read row');
    }
    if (!doc) throw new NotFoundError(`Row not found: ${rowId}`);
    const result = { row: this._docToRow(doc) };
    this._cacheSet(cacheKey, result);
    return this._clone(result);
  }

  async updateRow(slug, table, id, patch) {
    validateSlug(slug);
    const tableName = validateTableName(table);
    const rowId = validateRowId(String(id));
    const tableMeta = await this._requireTable(slug, tableName);
    const columns = this._tableColumns(tableMeta);
    if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
      throw new ValidationError('patch must be a non-empty plain object');
    }
    this._validateRow(patch, columns, 'patch');
    const path = `${this._dataCollection(slug, tableName)}/${rowId}`;
    let existing;
    try {
      existing = await this.firestore.getDocument(path);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to read row');
    }
    if (!existing) throw new NotFoundError(`Row not found: ${rowId}`);
    const merged = { ...existing.fields, ...patch };
    try {
      await this.firestore.setDocument(path, merged);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to update row');
    }
    this._cacheInvalidate(`row:${slug}:${tableName}:${rowId}`);
    this._invalidateRowCache(slug, tableName);
    return { row: { _id: rowId, ...merged } };
  }

  async deleteRow(slug, table, id) {
    validateSlug(slug);
    const tableName = validateTableName(table);
    const rowId = validateRowId(String(id));
    await this._requireTable(slug, tableName);
    let deleted;
    try {
      deleted = await this.firestore.deleteDocument(`${this._dataCollection(slug, tableName)}/${rowId}`);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to delete row');
    }
    if (!deleted) throw new NotFoundError(`Row not found: ${rowId}`);
    this._cacheInvalidate(`row:${slug}:${tableName}:${rowId}`);
    this._invalidateRowCache(slug, tableName);
    return { deleted: true, id: rowId };
  }

  async updateRows(slug, table, { where, set } = {}) {
    validateSlug(slug);
    const tableName = validateTableName(table);
    const tableMeta = await this._requireTable(slug, tableName);
    const columns = this._tableColumns(tableMeta);
    const cleanWhere = this._validateWhere(where, columns);
    if (!isPlainObject(set) || Object.keys(set).length === 0) {
      throw new ValidationError('set must be a non-empty plain object');
    }
    this._validateRow(set, columns, 'set');
    const structuredQuery = this._buildStructuredQuery(
      slug,
      tableName,
      { where: cleanWhere, limit: 500, offset: 0 },
      columns,
    );
    let docs;
    try {
      docs = await this.firestore.runQuery(structuredQuery);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to query rows');
    }
    if (docs.length === 0) return { updated: 0 };
    const writes = docs.map((doc) => ({
      update: {
        name: doc.name,
        fields: toFirestoreFields({ ...doc.fields, ...set }),
      },
    }));
    try {
      await this.firestore.commitAll(writes);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to update rows');
    }
    this._invalidateRowCache(slug, tableName);
    return { updated: docs.length };
  }

  async deleteRows(slug, table, { where } = {}) {
    validateSlug(slug);
    const tableName = validateTableName(table);
    const tableMeta = await this._requireTable(slug, tableName);
    const columns = this._tableColumns(tableMeta);
    const cleanWhere = this._validateWhere(where, columns);
    const structuredQuery = this._buildStructuredQuery(
      slug,
      tableName,
      { where: cleanWhere, limit: 500, offset: 0 },
      columns,
    );
    let docs;
    try {
      docs = await this.firestore.runQuery(structuredQuery);
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to query rows');
    }
    if (docs.length === 0) return { deleted: 0 };
    try {
      await this.firestore.commitAll(docs.map((doc) => ({ delete: doc.name })));
    } catch (err) {
      throw wrapFirestoreError(err, 'Failed to delete rows');
    }
    this._invalidateRowCache(slug, tableName);
    return { deleted: docs.length };
  }
}
