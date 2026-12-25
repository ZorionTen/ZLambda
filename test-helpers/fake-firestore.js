import { FirestoreHttpError, fromFirestoreFields, toFirestoreFields } from '../src/firestore.js';

const NAME_PREFIX = 'mem://documents/';
const BASE_UPDATE_TIME = '2026-01-01T00:00:00.000Z';

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function makeDoc(name, fields, updateTime = BASE_UPDATE_TIME) {
  const relative = name.slice(NAME_PREFIX.length);
  const parts = relative.split('/');
  return {
    name,
    id: parts[parts.length - 1],
    fields: clone(fields),
    createTime: BASE_UPDATE_TIME,
    updateTime,
  };
}

function compareValues(a, b) {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

function matchesFilter(fields, filter) {
  if (!filter) return true;
  if (filter.compositeFilter) {
    const op = filter.compositeFilter.op || 'AND';
    const filters = Array.isArray(filter.compositeFilter.filters) ? filter.compositeFilter.filters : [];
    if (op === 'OR') return filters.some((f) => matchesFilter(fields, f));
    return filters.every((f) => matchesFilter(fields, f));
  }
  if (filter.fieldFilter) {
    const f = filter.fieldFilter;
    const fieldPath = f.field?.fieldPath;
    const actual = fields[fieldPath];
    const expected = decodeValue(f.value);
    switch (f.op) {
      case 'EQUAL': return compareValues(actual, expected) === 0;
      case 'NOT_EQUAL': return compareValues(actual, expected) !== 0;
      case 'LESS_THAN': return compareValues(actual, expected) < 0;
      case 'LESS_THAN_OR_EQUAL': return compareValues(actual, expected) <= 0;
      case 'GREATER_THAN': return compareValues(actual, expected) > 0;
      case 'GREATER_THAN_OR_EQUAL': return compareValues(actual, expected) >= 0;
      default: return false;
    }
  }
  return true;
}

function decodeValue(value) {
  if (!value || typeof value !== 'object') return null;
  return fromFirestoreFields({ v: value }).v;
}

export function createFakeFirestore({ onRequest = null } = {}) {
  const docs = new Map();
  const updateTimes = new Map();
  let updateSeq = 0;
  const currentUpdateTime = (key) => updateTimes.get(key) || BASE_UPDATE_TIME;
  const touch = (key) => {
    updateSeq += 1;
    const next = new Date(Date.parse(BASE_UPDATE_TIME) + updateSeq * 1000).toISOString();
    updateTimes.set(key, next);
    return next;
  };
  const stats = {
    commits: 0,
    commitBatches: [],
    queries: 0,
    getDocument: 0,
    setDocument: 0,
    createDocument: 0,
    updateDocument: 0,
    deleteDocument: 0,
    listDocuments: 0,
    runQuery: 0,
    commit: 0,
    listCollectionIds: 0,
  };

  const api = {
    stats,
    docs,
    docName(relativePath) {
      return `${NAME_PREFIX}${String(relativePath).replace(/^\/+|\/+$/g, '')}`;
    },
    collectionUrl(relativePath) {
      return this.docName(relativePath);
    },
    docUrl(relativePath) {
      return this.docName(relativePath);
    },
    dump(collectionPath) {
      const prefix = `${NAME_PREFIX}${collectionPath}/`;
      const out = [];
      for (const [name, fields] of docs) {
        if (name.startsWith(prefix)) {
          const rest = name.slice(prefix.length);
          if (!rest.includes('/')) out.push(makeDoc(name, fields, currentUpdateTime(name)));
        }
      }
      return out;
    },
    seedDoc(relativePath, fields) {
      docs.set(`${NAME_PREFIX}${relativePath}`, clone(fields));
    },
    async getDocument(relativePath) {
      const key = `${NAME_PREFIX}${relativePath}`;
      if (!docs.has(key)) return null;
      return makeDoc(key, docs.get(key), currentUpdateTime(key));
    },
    async setDocument(relativePath, fields) {
      const key = `${NAME_PREFIX}${relativePath}`;
      docs.set(key, clone(fields));
      const updateTime = touch(key);
      return makeDoc(key, fields, updateTime);
    },
    async createDocument(collectionPath, fields, { docId } = {}) {
      const id = docId || `auto_${docs.size}_${Math.random().toString(36).slice(2, 8)}`;
      const key = `${NAME_PREFIX}${collectionPath}/${id}`;
      if (docs.has(key)) {
        throw new FirestoreHttpError(409, 'Document already exists', 'ALREADY_EXISTS');
      }
      docs.set(key, clone(fields));
      const updateTime = touch(key);
      return makeDoc(key, fields, updateTime);
    },
    async updateDocument(relativePath, fields, { exists, updateTime } = {}) {
      const key = `${NAME_PREFIX}${relativePath}`;
      const existing = docs.get(key);
      if (exists === true && !existing) throw new FirestoreHttpError(404, 'Document not found', 'NOT_FOUND');
      if (exists === false && existing) throw new FirestoreHttpError(409, 'Document exists', 'ALREADY_EXISTS');
      if (updateTime) {
        if (!existing || currentUpdateTime(key) !== updateTime) {
          throw new FirestoreHttpError(409, 'Update precondition failed', 'FAILED_PRECONDITION');
        }
      }
      docs.set(key, clone(fields));
      const nextUpdateTime = touch(key);
      return makeDoc(key, fields, nextUpdateTime);
    },
    async deleteDocument(relativePath) {
      const key = `${NAME_PREFIX}${relativePath}`;
      updateTimes.delete(key);
      return docs.delete(key);
    },
    async listDocuments(collectionPath, { pageSize = 300, pageToken = '' } = {}) {
      const all = api.dump(collectionPath);
      const offset = pageToken ? Number(pageToken) : 0;
      const page = all.slice(offset, offset + pageSize);
      const next = offset + pageSize < all.length ? String(offset + pageSize) : null;
      return { documents: page, nextPageToken: next };
    },
    async runQuery(structuredQuery) {
      stats.queries += 1;
      const collectionId = structuredQuery?.from?.[0]?.collectionId;
      if (!collectionId) return [];
      let list = api.dump(collectionId);
      const where = structuredQuery.where;
      if (where) list = list.filter((doc) => matchesFilter(doc.fields, where));
      const orderBy = Array.isArray(structuredQuery.orderBy) ? structuredQuery.orderBy[0] : null;
      if (orderBy?.field?.fieldPath) {
        const fieldPath = orderBy.field.fieldPath;
        const dir = orderBy.direction === 'DESCENDING' ? -1 : 1;
        list.sort((a, b) => dir * compareValues(a.fields[fieldPath], b.fields[fieldPath]));
      }
      const offset = Number(structuredQuery.offset) || 0;
      if (offset > 0) list = list.slice(offset);
      if (typeof structuredQuery.limit === 'number') list = list.slice(0, structuredQuery.limit);
      return list;
    },
    async commit(writes) {
      stats.commits += 1;
      stats.commitBatches.push(writes.length);
      for (const write of writes) {
        if (write.delete) {
          updateTimes.delete(write.delete);
          docs.delete(write.delete);
          continue;
        }
        if (write.update) {
          const key = write.update.name;
          const relative = key.startsWith(NAME_PREFIX) ? key.slice(NAME_PREFIX.length) : key;
          if (write.currentDocument?.exists === false && docs.has(`${NAME_PREFIX}${relative}`)) {
            throw new FirestoreHttpError(409, 'Document already exists', 'ALREADY_EXISTS');
          }
          const fields = fromFirestoreFields(write.update.fields || {});
          docs.set(`${NAME_PREFIX}${relative}`, clone(fields));
          touch(`${NAME_PREFIX}${relative}`);
        }
      }
      return { writeResults: writes.map(() => ({})) };
    },
    async commitAll(writes) {
      if (!Array.isArray(writes)) throw new TypeError('writes must be an array');
      for (let i = 0; i < writes.length; i += 500) {
        await api.commit(writes.slice(i, i + 500));
      }
      return writes.map(() => ({}));
    },
    async listCollectionIds() {
      const ids = new Set();
      for (const name of docs.keys()) {
        const rest = name.slice(NAME_PREFIX.length);
        const parts = rest.split('/');
        if (parts.length === 1) ids.add(parts[0]);
      }
      return { collectionIds: [...ids], nextPageToken: null };
    },
  };

  const methods = [
    ['getDocument', 'read'],
    ['setDocument', 'write'],
    ['createDocument', 'write'],
    ['updateDocument', 'write'],
    ['deleteDocument', 'write'],
    ['listDocuments', 'read'],
    ['runQuery', 'read'],
    ['commit', 'write'],
    ['listCollectionIds', 'read'],
  ];
  for (const [name, kind] of methods) {
    const original = api[name].bind(api);
    api[name] = async (...args) => {
      stats[name] += 1;
      const started = Date.now();
      try {
        const result = await original(...args);
        if (typeof onRequest === 'function') onRequest({ kind, ok: true, latencyMs: Date.now() - started });
        return result;
      } catch (err) {
        if (typeof onRequest === 'function') onRequest({ kind, ok: false, latencyMs: Date.now() - started });
        throw err;
      }
    };
  }
  return api;
}
