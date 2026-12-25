import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  FirestoreClient,
  FirestoreHttpError,
  parseServiceAccountJson,
  toFirestoreValue,
  toFirestoreFields,
  fromFirestoreValue,
  fromFirestoreFields,
  fromFirestoreDocument,
} from '../src/firestore.js';

const quietLogger = { log() {}, error() {}, warn() {} };

function makeServiceAccount(projectId = 'zlambda-test') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const json = JSON.stringify({
    type: 'service_account',
    project_id: projectId,
    client_email: `zlambda-firestore@${projectId}.iam.gserviceaccount.com`,
    private_key: privateKey,
  });
  return { json, privateKey, publicKey };
}

function fakeResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

function verifyJwt(assertion, publicKey, expectedAud, projectId) {
  const parts = String(assertion).split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.equal(header.alg, 'RS256');
  assert.equal(header.typ, 'JWT');
  assert.equal(claims.iss, `zlambda-firestore@${projectId}.iam.gserviceaccount.com`);
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/datastore');
  assert.equal(claims.aud, expectedAud);
  assert.equal(claims.exp - claims.iat, 3600);
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  assert.equal(verifier.verify(publicKey, Buffer.from(parts[2], 'base64url')), true);
}

test('parseServiceAccountJson accepts raw/base64/object and rejects bad input safely', () => {
  const { json, privateKey } = makeServiceAccount();
  assert.equal(parseServiceAccountJson(json).client_email, 'zlambda-firestore@zlambda-test.iam.gserviceaccount.com');
  assert.equal(parseServiceAccountJson(Buffer.from(json).toString('base64')).private_key, privateKey);
  assert.equal(
    parseServiceAccountJson({ project_id: 'p', client_email: 'a@b.c', private_key: 'placeholder-key' }).project_id,
    'p',
  );
  for (const bad of [
    '',
    'not-json',
    '{}',
    '[]',
    null,
    undefined,
    JSON.stringify({ project_id: 'p', client_email: 'a@b.c' }),
    JSON.stringify({ project_id: 'p', private_key: 'super-secret-key-value' }),
    JSON.stringify({ client_email: 'a@b.c', private_key: 'super-secret-key-value' }),
  ]) {
    let caught = null;
    try {
      parseServiceAccountJson(bad);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.match(caught.message, /FIREBASE_SERVICE_ACCOUNT_JSON/);
    assert.equal(caught.message.includes('super-secret-key-value'), false);
  }
});

test('Firestore value conversions round-trip', () => {
  assert.deepEqual(toFirestoreValue(null), { nullValue: null });
  assert.deepEqual(toFirestoreValue('hi'), { stringValue: 'hi' });
  assert.deepEqual(toFirestoreValue(true), { booleanValue: true });
  assert.deepEqual(toFirestoreValue(42), { integerValue: '42' });
  assert.deepEqual(toFirestoreValue(1.5), { doubleValue: 1.5 });
  assert.deepEqual(toFirestoreValue(123n), { integerValue: '123' });
  const iso = '2026-01-02T03:04:05.000Z';
  assert.deepEqual(toFirestoreValue(new Date(iso)), { timestampValue: iso });
  assert.deepEqual(toFirestoreValue([1, 'a', null]), {
    arrayValue: { values: [{ integerValue: '1' }, { stringValue: 'a' }, { nullValue: null }] },
  });
  assert.deepEqual(toFirestoreValue({ a: 1, b: { c: false } }), {
    mapValue: { fields: { a: { integerValue: '1' }, b: { mapValue: { fields: { c: { booleanValue: false } } } } } },
  });
  for (const bad of [undefined, () => {}, Symbol('x'), Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => toFirestoreValue(bad), TypeError);
  }

  for (const value of [null, 'text', true, 7, 2.25, [1, 'x', { y: null }], { a: 1, nested: { b: [true, 'z'] } }]) {
    assert.deepEqual(fromFirestoreValue(toFirestoreValue(value)), value);
  }
  assert.deepEqual(fromFirestoreValue({ timestampValue: iso }), new Date(iso));
  assert.deepEqual(toFirestoreValue(fromFirestoreValue({ timestampValue: iso })), { timestampValue: iso });
  assert.equal(fromFirestoreValue({ referenceValue: 'ref' }), 'ref');
  assert.equal(fromFirestoreValue({ bytesValue: 'YmFzZTY0' }), 'YmFzZTY0');
  assert.deepEqual(fromFirestoreValue({ geoPointValue: { latitude: 1, longitude: 2 } }), { latitude: 1, longitude: 2 });
  assert.deepEqual(fromFirestoreFields(toFirestoreFields({ a: 'x', b: 3 })), { a: 'x', b: 3 });
  const doc = fromFirestoreDocument({
    name: 'projects/p/databases/(default)/documents/users/a@b.com',
    fields: { email: { stringValue: 'a@b.com' } },
    updateTime: iso,
  });
  assert.equal(doc.id, 'a@b.com');
  assert.equal(doc.fields.email, 'a@b.com');
  assert.equal(doc.updateTime, iso);
});

test('FirestoreClient signs JWT, caches tokens, and performs REST operations', async () => {
  const { json, publicKey, privateKey } = makeServiceAccount();
  const tokenUri = 'https://oauth.example.test/token';
  const requests = [];
  let tokenCalls = 0;
  let listPage = 0;
  const projectId = 'zlambda-test';
  const dbPath = `/v1/projects/${projectId}/databases/(default)`;

  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    const u = new URL(url);
    requests.push({ url, method, headers: options.headers || {}, body: options.body });
    if (url === tokenUri) {
      tokenCalls += 1;
      const params = new URLSearchParams(options.body);
      assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      verifyJwt(params.get('assertion'), publicKey, tokenUri, projectId);
      return fakeResponse(200, { access_token: 'tok-access-1', expires_in: 3600 });
    }
    assert.equal(options.headers.Authorization, 'Bearer tok-access-1');
    const path = u.pathname;
    const decodedPath = decodeURIComponent(path);
    if (method === 'GET' && decodedPath === `${dbPath}/documents/users/a@b.com`) {
      return fakeResponse(404, { error: { code: 404, message: 'Document not found', status: 'NOT_FOUND' } });
    }
    if (method === 'GET' && decodedPath === `${dbPath}/documents/users/b@example.com`) {
      return fakeResponse(404, { error: { code: 404, message: 'Document not found', status: 'NOT_FOUND' } });
    }
    if (method === 'PATCH' && decodedPath.startsWith(`${dbPath}/documents/users/`)) {
      const id = decodedPath.slice(`${dbPath}/documents/users/`.length);
      const parsed = options.body ? JSON.parse(options.body) : {};
      return fakeResponse(200, {
        name: `projects/${projectId}/databases/(default)/documents/users/${id}`,
        fields: parsed.fields || {},
        updateTime: '2026-01-01T00:00:00.000Z',
      });
    }
    if (method === 'POST' && path === `${dbPath}/documents/users`) {
      const docId = u.searchParams.get('documentId');
      if (docId === 'dup@example.com') {
        return fakeResponse(409, { error: { code: 409, message: 'Document already exists', status: 'ALREADY_EXISTS' } });
      }
      const parsed = JSON.parse(options.body);
      return fakeResponse(200, {
        name: `projects/${projectId}/databases/(default)/documents/users/${docId}`,
        fields: parsed.fields || {},
      });
    }
    if (method === 'DELETE' && decodedPath.includes('/documents/users/')) {
      const id = decodedPath.slice(`${dbPath}/documents/users/`.length);
      if (id === 'missing') return fakeResponse(404, { error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } });
      return fakeResponse(200, {});
    }
    if (method === 'GET' && path === `${dbPath}/documents/clients`) {
      listPage += 1;
      if (listPage === 1) {
        assert.equal(u.searchParams.get('pageSize'), '300');
        return fakeResponse(200, {
          documents: [{
            name: `projects/${projectId}/databases/(default)/documents/clients/c1`,
            fields: { name: { stringValue: 'one' } },
          }],
          nextPageToken: 'page-2',
        });
      }
      assert.equal(u.searchParams.get('pageToken'), 'page-2');
      return fakeResponse(200, {
        documents: [{
          name: `projects/${projectId}/databases/(default)/documents/clients/c2`,
          fields: { name: { stringValue: 'two' } },
        }],
      });
    }
    if (method === 'POST' && path === `${dbPath}/documents:runQuery`) {
      assert.ok(options.body.includes('"collectionId":"clients"'));
      return fakeResponse(200, [
        { document: { name: `projects/${projectId}/databases/(default)/documents/clients/c1`, fields: { name: { stringValue: 'one' } } } },
        { readTime: '2026-01-01T00:00:00.000Z' },
      ]);
    }
    if (method === 'POST' && path === `${dbPath}/documents:commit`) {
      const parsed = JSON.parse(options.body);
      return fakeResponse(200, { writeResults: parsed.writes.map(() => ({})) });
    }
    if (method === 'POST' && path === `${dbPath}/documents:listCollectionIds`) {
      return fakeResponse(200, { collectionIds: ['users', 'sessions'], nextPageToken: 'next' });
    }
    return fakeResponse(500, { error: { code: 500, message: `unhandled ${method} ${path}`, status: 'INTERNAL' } });
  };

  const client = new FirestoreClient({
    serviceAccountJson: json,
    projectId,
    logger: quietLogger,
    fetchImpl,
    tokenUri,
  });
  assert.equal(client.databaseId, '(default)');
  assert.equal(await client.getDocument('users/a@b.com'), null);
  assert.equal(await client.getDocument('users/b@example.com'), null);

  const set = await client.setDocument('users/b@example.com', { email: 'b@example.com', n: 3 });
  assert.equal(set.id, 'b@example.com');
  assert.equal(set.fields.n, 3);

  const created = await client.createDocument('users', { email: 'c@example.com' }, { docId: 'c@example.com' });
  assert.equal(created.id, 'c@example.com');
  await assert.rejects(
    () => client.createDocument('users', { x: 1 }, { docId: 'dup@example.com' }),
    (err) => err instanceof FirestoreHttpError && err.statusCode === 409 && err.code === 'ALREADY_EXISTS',
  );

  await client.updateDocument('users/b@example.com', { n: 4 }, {
    updateMask: ['n', 'nested.x'],
    exists: true,
    updateTime: '2026-01-01T00:00:00.000Z',
  });
  const updateReq = requests.filter((r) => r.method === 'PATCH').at(-1);
  const updateUrl = new URL(updateReq.url);
  assert.deepEqual(updateUrl.searchParams.getAll('updateMask.fieldPaths'), ['n', 'nested.x']);
  assert.equal(updateUrl.searchParams.get('currentDocument.exists'), 'true');
  assert.equal(updateUrl.searchParams.get('currentDocument.updateTime'), '2026-01-01T00:00:00.000Z');
  assert.deepEqual(JSON.parse(updateReq.body), { fields: { n: { integerValue: '4' } } });

  assert.equal(await client.deleteDocument('users/missing'), false);
  assert.equal(await client.deleteDocument('users/b@example.com'), true);

  const first = await client.listDocuments('clients');
  assert.deepEqual(first.documents.map((d) => d.fields.name), ['one']);
  assert.equal(first.nextPageToken, 'page-2');
  const second = await client.listDocuments('clients', { pageToken: first.nextPageToken });
  assert.equal(second.documents[0].fields.name, 'two');
  assert.equal(second.nextPageToken, null);

  const rows = await client.runQuery({
    from: [{ collectionId: 'clients' }],
    where: { fieldFilter: { field: { fieldPath: 'name' }, op: 'EQUAL', value: { stringValue: 'one' } } },
    limit: 10,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'c1');

  const results = await client.commitAll(Array.from({ length: 1200 }, (_, i) => ({ delete: `docs/${i}` })));
  assert.equal(results.length, 1200);
  const commitRequests = requests.filter((r) => r.method === 'POST' && r.url.includes(':commit'));
  assert.equal(commitRequests.length, 3);
  assert.deepEqual(
    commitRequests.map((r) => JSON.parse(r.body).writes.length),
    [500, 500, 200],
  );

  const ids = await client.listCollectionIds();
  assert.deepEqual(ids, { collectionIds: ['users', 'sessions'], nextPageToken: 'next' });

  // Token is cached across all API calls; no request leaks private key or token in logs.
  assert.equal(tokenCalls, 1);
  const allText = JSON.stringify(requests.map((r) => ({ url: r.url, method: r.method })));
  assert.equal(allText.includes(privateKey), false);
});

test('FirestoreClient refreshes token once on 401, retries 429 and keeps errors secret-safe', async () => {
  const { json, publicKey, privateKey } = makeServiceAccount();
  const tokenUri = 'https://oauth.example.test/token';
  const tokenCalls = [];
  let apiCall = 0;
  const seenAuth = [];

  const fetchImpl = async (url, options = {}) => {
    if (url === tokenUri) {
      tokenCalls.push(1);
      const params = new URLSearchParams(options.body);
      verifyJwt(params.get('assertion'), publicKey, tokenUri, 'zlambda-test');
      return fakeResponse(200, { access_token: `tok-${tokenCalls.length}`, expires_in: 3600 });
    }
    seenAuth.push(options.headers.Authorization);
    apiCall += 1;
    if (apiCall === 1) return fakeResponse(401, { error: { code: 401, message: 'Unauthorized', status: 'UNAUTHENTICATED' } });
    if (apiCall === 2) return fakeResponse(429, { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } });
    if (url.includes('/documents/bad')) {
      return fakeResponse(403, { error: { code: 403, message: 'Missing permissions', status: 'PERMISSION_DENIED' } });
    }
    return fakeResponse(200, {
      name: 'projects/zlambda-test/databases/(default)/documents/ok/doc',
      fields: { a: { stringValue: 'b' } },
    });
  };

  const client = new FirestoreClient({
    serviceAccountJson: json,
    projectId: 'zlambda-test',
    logger: quietLogger,
    fetchImpl,
    tokenUri,
  });
  const doc = await client.getDocument('ok/doc');
  assert.equal(doc.fields.a, 'b');
  assert.equal(tokenCalls.length, 2);
  assert.deepEqual(seenAuth, ['Bearer tok-1', 'Bearer tok-2', 'Bearer tok-2']);

  let apiError = null;
  try {
    await client.getDocument('bad/doc');
  } catch (err) {
    apiError = err;
  }
  assert.ok(apiError instanceof FirestoreHttpError);
  assert.equal(apiError.statusCode, 403);
  assert.equal(apiError.code, 'PERMISSION_DENIED');
  assert.equal(apiError.message.includes('tok-2'), false);
  assert.equal(apiError.message.includes('PRIVATE KEY'), false);
  assert.equal(apiError.message.includes(privateKey), false);

  const failingTokenClient = new FirestoreClient({
    serviceAccountJson: json,
    projectId: 'zlambda-test',
    logger: quietLogger,
    tokenUri,
    fetchImpl: async () => fakeResponse(400, { error: 'invalid_grant' }),
  });
  let tokenError = null;
  try {
    await failingTokenClient.getDocument('ok/doc');
  } catch (err) {
    tokenError = err;
  }
  assert.ok(tokenError);
  assert.match(tokenError.message, /Google OAuth token request failed \(400\)/);
  assert.equal(tokenError.message.includes('PRIVATE KEY'), false);
  assert.equal(tokenError.message.includes('eyJ'), false);
});

test('FirestoreClient.commit normalizes document URLs to Firestore resource names', async () => {
  const { json } = makeServiceAccount();
  const tokenUri = 'https://oauth.example.test/token';
  let commitBody = null;
  const fetchImpl = async (url, options = {}) => {
    if (url === tokenUri) return fakeResponse(200, { access_token: 'tok-commit', expires_in: 3600 });
    const u = new URL(url);
    if ((options.method || 'GET') === 'POST' && u.pathname.endsWith('/documents:commit')) {
      commitBody = JSON.parse(options.body);
      return fakeResponse(200, { writeResults: [{}] });
    }
    return fakeResponse(500, { error: { message: 'unexpected', status: 'INTERNAL' } });
  };
  const client = new FirestoreClient({
    serviceAccountJson: json,
    projectId: 'zlambda-test',
    databaseId: '(default)',
    logger: quietLogger,
    fetchImpl,
    tokenUri,
  });
  const urlName = client.docName('zdb_demo__notes/abc123');
  assert.match(urlName, /^https:\/\/firestore\.googleapis\.com\//);
  await client.commit([
    { update: { name: urlName, fields: { title: { stringValue: 'x' } } }, currentDocument: { exists: false } },
    { delete: urlName },
    { delete: 'projects/zlambda-test/databases/(default)/documents/other/id' },
  ]);
  assert.equal(
    commitBody.writes[0].update.name,
    'projects/zlambda-test/databases/(default)/documents/zdb_demo__notes/abc123',
  );
  assert.equal(commitBody.writes[1].delete, 'projects/zlambda-test/databases/(default)/documents/zdb_demo__notes/abc123');
  assert.equal(commitBody.writes[2].delete, 'projects/zlambda-test/databases/(default)/documents/other/id');
});

test('FirestoreClient reports request telemetry via onRequest (excluding OAuth token calls)', async () => {
  const { json, publicKey } = makeServiceAccount();
  const tokenUri = 'https://oauth.example.test/token';
  const events = [];
  let tokenCalls = 0;
  const dbPath = '/v1/projects/zlambda-test/databases/(default)';
  const fetchImpl = async (url, options = {}) => {
    if (url === tokenUri) {
      tokenCalls += 1;
      const params = new URLSearchParams(options.body);
      verifyJwt(params.get('assertion'), publicKey, tokenUri, 'zlambda-test');
      return fakeResponse(200, { access_token: 'tok-telemetry', expires_in: 3600 });
    }
    const u = new URL(url);
    const method = options.method || 'GET';
    if (method === 'GET' && u.pathname === `${dbPath}/documents/a/b`) {
      return fakeResponse(200, { name: 'projects/zlambda-test/databases/(default)/documents/a/b', fields: { x: { integerValue: '1' } } });
    }
    if (method === 'PATCH' && u.pathname === `${dbPath}/documents/a/b`) {
      return fakeResponse(200, { name: 'projects/zlambda-test/databases/(default)/documents/a/b', fields: {} });
    }
    if (method === 'POST' && u.pathname === `${dbPath}/documents:runQuery`) return fakeResponse(200, []);
    if (method === 'DELETE') return fakeResponse(404, { error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } });
    if (method === 'POST' && u.pathname === `${dbPath}/documents:listCollectionIds`) return fakeResponse(200, { collectionIds: [] });
    if (method === 'POST' && u.pathname === `${dbPath}/documents:commit`) return fakeResponse(200, { writeResults: [{}] });
    return fakeResponse(500, { error: { message: 'unexpected', status: 'INTERNAL' } });
  };
  const client = new FirestoreClient({
    serviceAccountJson: json,
    projectId: 'zlambda-test',
    logger: quietLogger,
    fetchImpl,
    tokenUri,
    onRequest: (event) => events.push(event),
  });
  await client.getDocument('a/b');
  await client.setDocument('a/b', { x: 2 });
  await client.runQuery({ from: [{ collectionId: 'c' }] });
  assert.equal(await client.deleteDocument('missing'), false);
  await client.listCollectionIds();
  await client.commit([{ delete: 'x' }]);
  assert.equal(tokenCalls, 1);
  assert.deepEqual(events.map((e) => e.kind), ['read', 'write', 'read', 'write', 'read', 'write']);
  assert.deepEqual(events.map((e) => e.ok), [true, true, true, false, true, true]);
  for (const event of events) {
    assert.equal(typeof event.latencyMs, 'number');
    assert.ok(event.latencyMs >= 0);
  }
});
