import { FirestoreHttpError, fromFirestoreFields, toFirestoreFields } from './firestore.js';

export class FirestoreCompatError extends Error {
  constructor(statusCode, firestoreStatus, message) {
    const msg = message || firestoreStatus || 'Firestore error';
    super(msg);
    this.name = 'FirestoreCompatError';
    this.statusCode = statusCode;
    this.firestoreStatus = firestoreStatus || 'INTERNAL';
    this.firestoreMessage = msg;
    this.expose = true;
  }
}

function invalid(message) {
  return new FirestoreCompatError(400, 'INVALID_ARGUMENT', message);
}

function mapError(err) {
  if (err instanceof FirestoreCompatError) return err;
  if (err instanceof FirestoreHttpError) {
    if (err.statusCode === 404) return new FirestoreCompatError(404, 'NOT_FOUND', 'Document not found');
    if (err.statusCode === 409) {
      return new FirestoreCompatError(409, err.firestoreStatus || 'ALREADY_EXISTS', err.firestoreMessage || 'Conflict');
    }
    if (err.statusCode === 400) {
      return new FirestoreCompatError(400, 'INVALID_ARGUMENT', err.firestoreMessage || 'Invalid argument');
    }
    if (err.statusCode === 429) {
      return new FirestoreCompatError(429, 'RESOURCE_EXHAUSTED', err.firestoreMessage || 'Resource exhausted');
    }
    return new FirestoreCompatError(503, 'UNAVAILABLE', err.firestoreMessage || 'Firestore unavailable');
  }
  return new FirestoreCompatError(500, 'INTERNAL', 'Internal server error');
}

function validateSegment(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1500) {
    throw invalid(`Invalid ${label}`);
  }
  if (value.includes('/') || value === '.' || value === '..' || value.includes('\0')) {
    throw invalid(`Invalid ${label}`);
  }
  return value;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const DEFAULT_ALLOWED_COLLECTIONS = ['clients', 'pairings', 'agents'];

export class FirestoreCompat {
  constructor({
    firestore,
    logger = console,
    allowedCollections = DEFAULT_ALLOWED_COLLECTIONS,
  } = {}) {
    if (!firestore) throw new Error('FirestoreCompat requires a firestore client');
    if (!Array.isArray(allowedCollections)) {
      throw new Error('FirestoreCompat allowedCollections must be an array');
    }
    const allowed = new Set();
    for (const name of allowedCollections) {
      if (typeof name !== 'string' || name === '') {
        throw new Error('FirestoreCompat allowedCollections entries must be non-empty strings');
      }
      allowed.add(name);
    }
    this.firestore = firestore;
    this.logger = logger || console;
    this.allowedCollections = allowed;
  }

  _assertCollection(collection) {
    validateSegment(collection, 'collection');
    if (collection.startsWith('zlambda_') || collection.startsWith('zdb_')) {
      throw new FirestoreCompatError(403, 'PERMISSION_DENIED', 'Collection is not accessible through this endpoint');
    }
    if (!this.allowedCollections.has(collection)) {
      throw new FirestoreCompatError(403, 'PERMISSION_DENIED', 'Collection is not accessible through this endpoint');
    }
    return collection;
  }

  _wireDocument(doc, prefix, collection) {
    const id = doc?.id || '';
    const wire = {
      name: `${prefix}/${collection}/${id}`,
      fields: toFirestoreFields(doc?.fields || {}),
    };
    if (doc?.createTime) wire.createTime = doc.createTime;
    if (doc?.updateTime) wire.updateTime = doc.updateTime;
    return wire;
  }

  async getDocument({ collection, docId, prefix } = {}) {
    this._assertCollection(collection);
    validateSegment(docId, 'document id');
    if (typeof prefix !== 'string' || prefix === '') throw invalid('Invalid document path prefix');
    let doc;
    try {
      doc = await this.firestore.getDocument(`${collection}/${docId}`);
    } catch (err) {
      throw mapError(err);
    }
    if (!doc) throw new FirestoreCompatError(404, 'NOT_FOUND', 'Document not found');
    return this._wireDocument({ ...doc, id: docId }, prefix, collection);
  }

  async patchDocument({ collection, docId, body, updateMask = [], exists, updateTime, prefix } = {}) {
    this._assertCollection(collection);
    validateSegment(docId, 'document id');
    if (typeof prefix !== 'string' || prefix === '') throw invalid('Invalid document path prefix');
    if (!isPlainObject(body)) throw invalid('Request body must be a JSON object');
    const wireFields = body.fields === undefined ? {} : body.fields;
    if (!isPlainObject(wireFields)) throw invalid('fields must be an object');
    let incoming;
    try {
      incoming = fromFirestoreFields(wireFields);
    } catch {
      throw invalid('Invalid fields');
    }
    const path = `${collection}/${docId}`;
    let existing;
    try {
      existing = await this.firestore.getDocument(path);
    } catch (err) {
      throw mapError(err);
    }
    if (exists === false && existing) {
      throw new FirestoreCompatError(409, 'ALREADY_EXISTS', 'Document already exists');
    }
    if (exists === true && !existing) {
      throw new FirestoreCompatError(404, 'NOT_FOUND', 'Document not found');
    }
    if (updateTime !== undefined && updateTime !== null && updateTime !== '') {
      if (!existing || existing.updateTime !== updateTime) {
        throw new FirestoreCompatError(409, 'FAILED_PRECONDITION', 'Document updateTime does not match');
      }
    }
    let merged;
    if (Array.isArray(updateMask) && updateMask.length > 0) {
      merged = { ...(existing?.fields || {}) };
      for (const fieldPath of updateMask) {
        if (typeof fieldPath !== 'string' || fieldPath === '') throw invalid('Invalid updateMask field path');
        if (Object.prototype.hasOwnProperty.call(incoming, fieldPath)) merged[fieldPath] = incoming[fieldPath];
        else delete merged[fieldPath];
      }
    } else {
      merged = { ...incoming };
    }
    let saved;
    try {
      saved = await this.firestore.setDocument(path, merged);
    } catch (err) {
      throw mapError(err);
    }
    return this._wireDocument({ ...(saved || {}), id: docId, fields: merged }, prefix, collection);
  }

  async deleteDocument({ collection, docId } = {}) {
    this._assertCollection(collection);
    validateSegment(docId, 'document id');
    let deleted;
    try {
      deleted = await this.firestore.deleteDocument(`${collection}/${docId}`);
    } catch (err) {
      throw mapError(err);
    }
    if (!deleted) throw new FirestoreCompatError(404, 'NOT_FOUND', 'Document not found');
    return {};
  }

  async listDocuments({ collection, pageSize = 300, pageToken = '', prefix } = {}) {
    this._assertCollection(collection);
    if (typeof prefix !== 'string' || prefix === '') throw invalid('Invalid document path prefix');
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) {
      throw invalid('pageSize must be an integer between 1 and 1000');
    }
    if (typeof pageToken !== 'string') throw invalid('pageToken must be a string');
    let res;
    try {
      res = await this.firestore.listDocuments(collection, { pageSize, pageToken });
    } catch (err) {
      throw mapError(err);
    }
    const docs = Array.isArray(res?.documents) ? res.documents : [];
    const result = { documents: docs.map((doc) => this._wireDocument(doc, prefix, collection)) };
    if (res?.nextPageToken) result.nextPageToken = res.nextPageToken;
    return result;
  }

  async runQuery({ structuredQuery, prefix } = {}) {
    if (typeof prefix !== 'string' || prefix === '') throw invalid('Invalid document path prefix');
    if (!isPlainObject(structuredQuery)) throw invalid('structuredQuery must be an object');
    const from = structuredQuery.from;
    if (!Array.isArray(from) || from.length === 0 || !isPlainObject(from[0])) {
      throw invalid('structuredQuery.from must be a non-empty array');
    }
    for (const entry of from) {
      if (!isPlainObject(entry)) throw invalid('structuredQuery.from entries must be objects');
      this._assertCollection(entry.collectionId);
    }
    const collection = from[0].collectionId;
    let docs;
    try {
      docs = await this.firestore.runQuery(structuredQuery);
    } catch (err) {
      throw mapError(err);
    }
    const list = Array.isArray(docs) ? docs : [];
    return list.map((doc) => ({ document: this._wireDocument(doc, prefix, collection) }));
  }
}
