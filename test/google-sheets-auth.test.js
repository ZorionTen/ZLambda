import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AppError } from '../src/errors.js';
import {
  AuthService,
  GoogleSheetsClient,
  GoogleSheetsUserStore,
  parseServiceAccountJson,
} from '../src/auth.js';

const quietLogger = { log() {}, error() {}, warn() {} };
const USERS_HEADER = ['id', 'email', 'password_hash', 'created_at', 'updated_at'];
const SESSIONS_HEADER = ['token_hash', 'user_id', 'email', 'expires_at', 'created_at', 'updated_at'];

class FakeSheetsClient {
  constructor({ usersTab = 'Users', sessionsTab = 'Sessions', initialUsers, initialSessions } = {}) {
    this.usersTab = usersTab;
    this.sessionsTab = sessionsTab;
    this.tabs = new Map();
    if (initialUsers) this.setRows(usersTab, initialUsers);
    if (initialSessions) this.setRows(sessionsTab, initialSessions);
    this.ensureTabsCalls = 0;
    this.calls = [];
  }

  setRows(tab, rows) {
    this.tabs.set(tab, rows.map((row) => row.slice()));
  }

  getRows(tab) {
    return (this.tabs.get(tab) || []).map((row) => row.slice());
  }

  async ensureTabs() {
    this.ensureTabsCalls += 1;
    if (!this.tabs.has(this.usersTab) || this.tabs.get(this.usersTab).length === 0) {
      this.setRows(this.usersTab, [USERS_HEADER]);
    }
    if (!this.tabs.has(this.sessionsTab) || this.tabs.get(this.sessionsTab).length === 0) {
      this.setRows(this.sessionsTab, [SESSIONS_HEADER]);
    }
  }

  async getValues(range) {
    const match = /^(.+)!A(\d+)(?::[A-Z]+\d*)?$/.exec(range);
    if (!match) throw new Error(`Unexpected range: ${range}`);
    const tab = match[1];
    const startRow = Number(match[2]);
    const rows = this.tabs.get(tab) || [];
    this.calls.push({ method: 'getValues', range });
    return rows.slice(startRow - 1).map((row) => row.slice());
  }

  async appendValues(range, rows) {
    const tab = range.split('!')[0];
    if (!this.tabs.has(tab)) this.tabs.set(tab, []);
    const sheet = this.tabs.get(tab);
    const firstRow = sheet.length + 1;
    for (const row of rows) sheet.push(row.slice());
    this.calls.push({ method: 'appendValues', range, rows });
    const lastRow = sheet.length;
    return { updates: { updatedRange: `${tab}!A${firstRow}:F${lastRow}`, updatedRows: rows.length } };
  }

  async updateValues(range, rows) {
    const match = /^(.+)!A(\d+):F(\d+)$/.exec(range);
    if (!match) throw new Error(`Unexpected update range: ${range}`);
    const tab = match[1];
    const start = Number(match[2]);
    const end = Number(match[3]);
    if (!this.tabs.has(tab)) this.tabs.set(tab, []);
    const sheet = this.tabs.get(tab);
    while (sheet.length < end) sheet.push([]);
    for (let i = 0; i < rows.length; i += 1) sheet[start - 1 + i] = rows[i].slice();
    this.calls.push({ method: 'updateValues', range, rows });
    return {};
  }

  async deleteRows(tab, rowNumbers) {
    const sheet = this.tabs.get(tab) || [];
    const sorted = [...new Set(rowNumbers.map(Number))].sort((a, b) => b - a);
    this.calls.push({ method: 'deleteRows', tab, rowNumbers: sorted });
    for (const row of sorted) sheet.splice(row - 1, 1);
    return {};
  }
}

function makeSheetAuth(client, nowRef) {
  const now = () => nowRef.value;
  const store = new GoogleSheetsUserStore({ client, logger: quietLogger, now });
  const service = new AuthService({ store, logger: quietLogger, now });
  return { store, service };
}

test('GoogleSheetsUserStore seeds, persists and reloads users and sessions from sheet rows', async () => {
  const client = new FakeSheetsClient();
  const nowRef = { value: Date.now() };
  const { store, service } = makeSheetAuth(client, nowRef);
  await service.init();
  assert.equal(client.ensureTabsCalls, 1);
  assert.deepEqual(client.getRows('Users'), [USERS_HEADER]);
  assert.deepEqual(client.getRows('Sessions'), [SESSIONS_HEADER]);

  const seeded = await service.seedUser({ email: ' User@Example.COM ', password: 'test-password-1' });
  assert.equal(seeded.created, true);
  assert.equal(seeded.user.id, '1');
  assert.equal(seeded.user.email, 'user@example.com');
  const usersRows = client.getRows('Users');
  assert.equal(usersRows.length, 2);
  assert.equal(usersRows[1][0], '1');
  assert.equal(usersRows[1][1], 'user@example.com');
  assert.match(usersRows[1][2], /^scrypt\$16384\$8\$1\$/);
  assert.equal(JSON.stringify(usersRows).includes('test-password-1'), false);
  assert.ok(!Number.isNaN(Date.parse(usersRows[1][3])));
  assert.ok(!Number.isNaN(Date.parse(usersRows[1][4])));

  await assert.rejects(
    () => store.createUser({ email: 'USER@example.com', passwordHash: 'hash' }),
    (err) => err.code === '23505',
  );
  assert.equal(client.getRows('Users').length, 2);

  const login1 = await service.login('user@example.com', 'test-password-1', { ip: '198.51.100.1' });
  assert.equal(login1.user.id, '1');
  const sessionsRows = client.getRows('Sessions');
  assert.equal(sessionsRows.length, 2);
  const row = sessionsRows[1];
  assert.equal(row[0], crypto.createHash('sha256').update(login1.token).digest('hex'));
  assert.equal(row[1], '1');
  assert.equal(row[2], 'user@example.com');
  assert.equal(Number(row[3]), login1.expiresAt);
  assert.equal(JSON.stringify(sessionsRows).includes(login1.token), false);
  assert.equal(client.calls.some((c) => c.method === 'appendValues' && c.range === `${'Sessions'}!A:F`), true);

  // A brand new store instance (simulating a process restart) reads the same sheet rows.
  const { service: service2 } = makeSheetAuth(client, nowRef);
  await service2.init();
  assert.deepEqual(await service2.authenticateSession(login1.token), { id: '1', email: 'user@example.com' });
  const seedAgain = await service2.seedUser({ email: 'user@example.com', password: 'other-password-2' });
  assert.equal(seedAgain.created, false);
  await assert.rejects(
    () => service2.login('user@example.com', 'other-password-2', { ip: '198.51.100.2' }),
    (err) => err instanceof AppError && err.statusCode === 401,
  );
});

test('GoogleSheetsUserStore deletes rows and keeps row numbers aligned across logout and append', async () => {
  const client = new FakeSheetsClient();
  const nowRef = { value: Date.now() };
  const { service } = makeSheetAuth(client, nowRef);
  await service.init();
  await service.seedUser({ email: 'user@example.com', password: 'test-password-1' });

  const loginA = await service.login('user@example.com', 'test-password-1', { ip: '198.51.100.10' });
  const loginB = await service.login('user@example.com', 'test-password-1', { ip: '198.51.100.11' });
  assert.equal(client.getRows('Sessions').length, 3);
  assert.equal(client.getRows('Sessions')[1][0], crypto.createHash('sha256').update(loginA.token).digest('hex'));
  assert.equal(client.getRows('Sessions')[2][0], crypto.createHash('sha256').update(loginB.token).digest('hex'));

  // Delete row 2 (session A); B shifts to row 2 in both the sheet and the store cache.
  await service.logout(loginA.token);
  assert.deepEqual(client.calls.at(-1), { method: 'deleteRows', tab: 'Sessions', rowNumbers: [2] });
  assert.equal(client.getRows('Sessions').length, 2);
  assert.equal(await service.authenticateSession(loginA.token), null);
  assert.deepEqual(await service.authenticateSession(loginB.token), { id: '1', email: 'user@example.com' });

  // Appending C goes to row 3, then deleting B must delete row 2 (not row 3).
  const loginC = await service.login('user@example.com', 'test-password-1', { ip: '198.51.100.12' });
  assert.equal(client.getRows('Sessions').length, 3);
  await service.logout(loginB.token);
  assert.deepEqual(client.calls.at(-1), { method: 'deleteRows', tab: 'Sessions', rowNumbers: [2] });
  const remaining = client.getRows('Sessions');
  assert.equal(remaining.length, 2);
  assert.equal(remaining[1][0], crypto.createHash('sha256').update(loginC.token).digest('hex'));
  assert.equal(await service.authenticateSession(loginB.token), null);
  assert.deepEqual(await service.authenticateSession(loginC.token), { id: '1', email: 'user@example.com' });

  await service.logout(loginC.token);
  assert.deepEqual(client.getRows('Sessions'), [SESSIONS_HEADER]);
});

test('GoogleSheetsUserStore prunes expired sessions on init and on lookup', async () => {
  const client = new FakeSheetsClient();
  const nowRef = { value: Date.now() };
  const { service } = makeSheetAuth(client, nowRef);
  await service.init();
  await service.seedUser({ email: 'user@example.com', password: 'test-password-1' });
  const login = await service.login('user@example.com', 'test-password-1', { ip: '198.51.100.20' });

  // Advance past the 7-day session TTL; lazy lookup deletes the expired row.
  nowRef.value += 8 * 24 * 60 * 60 * 1000;
  assert.equal(await service.authenticateSession(login.token), null);
  assert.equal(client.calls.some((c) => c.method === 'deleteRows' && c.tab === 'Sessions'), true);
  assert.deepEqual(client.getRows('Sessions'), [SESSIONS_HEADER]);

  // Expired rows present at startup are pruned during init().
  const oldExpiry = nowRef.value - 1000;
  const nowIso = new Date(nowRef.value).toISOString();
  client.setRows('Sessions', [
    SESSIONS_HEADER,
    ['f'.repeat(64), '1', 'user@example.com', oldExpiry, nowIso, nowIso],
    ['e'.repeat(64), '1', 'user@example.com', oldExpiry - 5000, nowIso, nowIso],
  ]);
  const beforeIndex = client.calls.length;
  const { service: service2 } = makeSheetAuth(client, nowRef);
  await service2.init();
  const deleteCalls = client.calls.slice(beforeIndex).filter((c) => c.method === 'deleteRows');
  assert.equal(deleteCalls.length, 1);
  assert.deepEqual(deleteCalls[0].rowNumbers, [3, 2]);
  assert.deepEqual(client.getRows('Sessions'), [SESSIONS_HEADER]);
  assert.equal(await service2.authenticateSession('f'.repeat(64)), null);
});

test('GoogleSheetsUserStore replaces an existing session row for the same token hash', async () => {
  const client = new FakeSheetsClient();
  const nowRef = { value: Date.now() };
  const { store } = makeSheetAuth(client, nowRef);
  await store.init();
  await store.createUser({ email: 'user@example.com', passwordHash: 'scrypt$placeholder' });
  const tokenHash = 'a'.repeat(64);
  await store.createSession({ tokenHash, userId: '1', expiresAt: nowRef.value + 1000 });
  await store.createSession({ tokenHash, userId: '1', expiresAt: nowRef.value + 5000 });
  const rows = client.getRows('Sessions');
  assert.equal(rows.length, 2);
  assert.equal(Number(rows[1][3]), nowRef.value + 5000);
  const session = await store.findSession(tokenHash);
  assert.equal(session.expiresAt.getTime(), nowRef.value + 5000);
  assert.equal(client.calls.some((c) => c.method === 'updateValues' && c.range === 'Sessions!A2:F2'), true);
});

test('GoogleSheetsUserStore serializes concurrent logins and logouts', async () => {
  const client = new FakeSheetsClient();
  const nowRef = { value: Date.now() };
  const { service } = makeSheetAuth(client, nowRef);
  await service.init();
  await service.seedUser({ email: 'user@example.com', password: 'test-password-1' });

  const logins = await Promise.all(
    Array.from({ length: 4 }, (_, i) => service.login('user@example.com', 'test-password-1', {
      ip: `198.51.100.${30 + i}`,
    })),
  );
  assert.equal(client.getRows('Sessions').length, 5);
  const { service: reloaded } = makeSheetAuth(client, nowRef);
  await reloaded.init();
  for (const login of logins) {
    assert.deepEqual(await reloaded.authenticateSession(login.token), { id: '1', email: 'user@example.com' });
  }

  await Promise.all([reloaded.logout(logins[0].token), reloaded.logout(logins[2].token)]);
  const { service: finalService } = makeSheetAuth(client, nowRef);
  await finalService.init();
  assert.equal(await finalService.authenticateSession(logins[0].token), null);
  assert.equal(await finalService.authenticateSession(logins[2].token), null);
  assert.ok(await finalService.authenticateSession(logins[1].token));
  assert.ok(await finalService.authenticateSession(logins[3].token));
  assert.equal(client.getRows('Sessions').length, 3);
});

test('GoogleSheetsUserStore supports custom tab names', async () => {
  const client = new FakeSheetsClient({ usersTab: 'Accounts', sessionsTab: 'Logins' });
  const nowRef = { value: Date.now() };
  const store = new GoogleSheetsUserStore({
    client,
    usersTab: 'Accounts',
    sessionsTab: 'Logins',
    logger: quietLogger,
    now: () => nowRef.value,
  });
  const service = new AuthService({ store, logger: quietLogger, now: () => nowRef.value });
  await service.init();
  await service.seedUser({ email: 'custom@example.com', password: 'test-password-1' });
  const login = await service.login('custom@example.com', 'test-password-1', { ip: '198.51.100.60' });
  assert.equal(client.getRows('Accounts').length, 2);
  assert.equal(client.getRows('Logins').length, 2);
  assert.equal(client.getRows('Users').length, 0);
  assert.deepEqual(await service.authenticateSession(login.token), { id: '1', email: 'custom@example.com' });
});

function makeServiceAccount() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const json = JSON.stringify({
    type: 'service_account',
    client_email: 'zlambda-auth@example.iam.gserviceaccount.com',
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

function verifyJwt(assertion, publicKey, expectedAud) {
  const parts = String(assertion).split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.equal(header.alg, 'RS256');
  assert.equal(header.typ, 'JWT');
  assert.equal(claims.iss, 'zlambda-auth@example.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/spreadsheets');
  assert.equal(claims.aud, expectedAud);
  assert.equal(claims.exp - claims.iat, 3600);
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  assert.equal(verifier.verify(publicKey, Buffer.from(parts[2], 'base64url')), true);
}

test('GoogleSheetsClient signs JWT, caches tokens, ensures tabs/headers and calls Sheets API', async () => {
  const { json, privateKey, publicKey } = makeServiceAccount();
  const tokenUri = 'https://oauth2.example.test/token';
  const baseUrl = 'https://sheets.example.test/v4';
  const requests = [];
  let metaCalls = 0;
  let tokenCalls = 0;

  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    const u = new URL(url);
    requests.push({ url, method, headers: options.headers || {}, body: options.body });
    if (url === tokenUri) {
      tokenCalls += 1;
      const params = new URLSearchParams(options.body);
      assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      verifyJwt(params.get('assertion'), publicKey, tokenUri);
      return fakeResponse(200, { access_token: 'tok-access-1', expires_in: 3600 });
    }
    assert.equal(u.origin, new URL(baseUrl).origin);
    assert.equal(options.headers.Authorization, 'Bearer tok-access-1');
    const pathNoBase = u.pathname.slice('/v4'.length);
    if (method === 'GET' && pathNoBase === '/spreadsheets/test-sheet') {
      metaCalls += 1;
      if (metaCalls === 1) {
        return fakeResponse(200, { sheets: [{ properties: { sheetId: 0, title: 'Users' } }] });
      }
      return fakeResponse(200, {
        sheets: [
          { properties: { sheetId: 0, title: 'Users' } },
          { properties: { sheetId: 7, title: 'Sessions' } },
        ],
      });
    }
    if (method === 'POST' && pathNoBase === '/spreadsheets/test-sheet:batchUpdate') {
      const body = JSON.parse(options.body);
      if (body.requests?.[0]?.deleteDimension) return fakeResponse(200, {});
      assert.deepEqual(body.requests, [{ addSheet: { properties: { title: 'Sessions' } } }]);
      return fakeResponse(200, { replies: [{}] });
    }
    if (method === 'GET' && pathNoBase.startsWith('/spreadsheets/test-sheet/values/')) {
      // Empty header rows so ensureTabs writes the headers.
      return fakeResponse(200, {});
    }
    if (method === 'PUT' && pathNoBase.startsWith('/spreadsheets/test-sheet/values/')) {
      return fakeResponse(200, {});
    }
    if (method === 'POST' && pathNoBase.includes('/values/') && pathNoBase.endsWith(':append')) {
      return fakeResponse(200, { updates: { updatedRange: 'Sessions!A2:F2' } });
    }
    return fakeResponse(404, { error: 'not found' });
  };

  const client = new GoogleSheetsClient({
    serviceAccountJson: json,
    spreadsheetId: 'test-sheet',
    logger: quietLogger,
    fetchImpl,
    tokenUri,
    baseUrl,
  });
  await client.ensureTabs();

  assert.equal(tokenCalls, 1);
  assert.equal(client._sheetIds.get('Users'), 0);
  assert.equal(client._sheetIds.get('Sessions'), 7);
  const batch = requests.find((r) => r.method === 'POST' && r.url.endsWith(':batchUpdate'));
  assert.ok(batch);
  assert.equal(JSON.parse(batch.body).requests[0].addSheet.properties.title, 'Sessions');
  const headerUpdates = requests.filter((r) => r.method === 'PUT');
  assert.equal(headerUpdates.length, 2);
  assert.deepEqual(JSON.parse(headerUpdates[0].body).values, [USERS_HEADER]);
  assert.ok(headerUpdates[0].url.includes(encodeURIComponent('Users!A1:E1')));
  assert.ok(headerUpdates[0].url.includes('valueInputOption=RAW'));
  assert.deepEqual(JSON.parse(headerUpdates[1].body).values, [SESSIONS_HEADER]);
  assert.ok(headerUpdates[1].url.includes(encodeURIComponent('Sessions!A1:F1')));

  // getValues / appendValues / updateValues request shapes.
  assert.deepEqual(await client.getValues('Users!A2:E'), []);
  const getReq = requests.find((r) => r.method === 'GET' && r.url.includes('/values/Users!A2'));
  assert.ok(getReq.url.includes(encodeURIComponent('Users!A2:E')));
  assert.ok(getReq.url.includes('valueRenderOption=UNFORMATTED_VALUE'));

  await client.appendValues('Sessions!A:F', [['h', '1', 'e', 123, 'c', 'u']]);
  const appendReq = requests.find((r) => r.method === 'POST' && r.url.includes(':append'));
  assert.ok(appendReq.url.includes(encodeURIComponent('Sessions!A:F') + ':append'));
  assert.ok(appendReq.url.includes('valueInputOption=RAW'));
  assert.ok(appendReq.url.includes('insertDataOption=INSERT_ROWS'));
  assert.deepEqual(JSON.parse(appendReq.body), { values: [['h', '1', 'e', 123, 'c', 'u']] });

  // deleteRows merges adjacent rows, deletes descending, and uses the tab's sheetId.
  await client.deleteRows('Sessions', [5, 2, 3, 3]);
  const deleteReq = requests.find((r) => r.method === 'POST' && r.url.endsWith(':batchUpdate') && r !== batch);
  const deleteBody = JSON.parse(deleteReq.body);
  assert.deepEqual(deleteBody, {
    requests: [
      {
        deleteDimension: {
          range: { sheetId: 7, dimension: 'ROWS', startIndex: 4, endIndex: 5 },
        },
      },
      {
        deleteDimension: {
          range: { sheetId: 7, dimension: 'ROWS', startIndex: 1, endIndex: 3 },
        },
      },
    ],
  });

  // Token stays cached across API calls; ensureTabs is idempotent.
  await client.ensureTabs();
  assert.equal(tokenCalls, 1);
});

test('GoogleSheetsClient retries once on 401, handles errors safely and accepts base64 service accounts', async () => {
  const { json, privateKey, publicKey } = makeServiceAccount();
  const tokenUri = 'https://oauth2.example.test/token';
  const baseUrl = 'https://sheets.example.test/v4';
  const requests = [];
  let tokenCalls = 0;
  let apiCalls = 0;
  let expireToken = false;

  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET' });
    if (url === tokenUri) {
      tokenCalls += 1;
      const params = new URLSearchParams(options.body);
      verifyJwt(params.get('assertion'), publicKey, tokenUri);
      return fakeResponse(200, { access_token: `tok-${tokenCalls}`, expires_in: 3600 });
    }
    apiCalls += 1;
    if (expireToken) {
      expireToken = false;
      return fakeResponse(401, { error: 'unauthorized' });
    }
    if (decodeURIComponent(url).includes('/values/Bad!A1:E1')) {
      return fakeResponse(403, { error: 'permission_denied' });
    }
    return fakeResponse(200, { values: [['ok']] });
  };

  const b64 = Buffer.from(json, 'utf8').toString('base64');
  const client = new GoogleSheetsClient({
    serviceAccountJson: b64,
    spreadsheetId: 'sheet',
    logger: quietLogger,
    fetchImpl,
    tokenUri,
    baseUrl,
  });
  assert.equal((await client.getValues('Users!A1:E1'))[0][0], 'ok');
  assert.equal(tokenCalls, 1);

  // Force a 401 on the next API call; client clears the token and retries once.
  client._accessToken = 'stale-token';
  client._tokenExpiresAt = Date.now() + 3600000;
  expireToken = true;
  const retried = await client.getValues('Users!A2:E');
  assert.equal(retried[0][0], 'ok');
  assert.equal(tokenCalls, 2);
  assert.equal(client._accessToken, 'tok-2');

  // API error messages include method/path/status but never the access token or key.
  let apiError;
  try {
    await client.getValues('Bad!A1:E1');
  } catch (err) {
    apiError = err;
  }
  assert.ok(apiError);
  assert.match(apiError.message, /Google Sheets API GET \/v4\/spreadsheets\/sheet\/values\/.* failed \(403\)/);
  assert.equal(apiError.message.includes('tok-2'), false);
  assert.equal(apiError.message.includes('PRIVATE KEY'), false);
  assert.equal(apiError.message.includes(privateKey), false);

  // Token endpoint failure never echoes the assertion or private key.
  const failingClient = new GoogleSheetsClient({
    serviceAccountJson: json,
    spreadsheetId: 'sheet',
    logger: quietLogger,
    tokenUri,
    baseUrl,
    fetchImpl: async () => fakeResponse(400, { error: 'invalid_grant' }),
  });
  let tokenError;
  try {
    await failingClient.getValues('Users!A1:E1');
  } catch (err) {
    tokenError = err;
  }
  assert.ok(tokenError);
  assert.match(tokenError.message, /Google OAuth token request failed \(400\)/);
  assert.equal(tokenError.message.includes('PRIVATE KEY'), false);
  assert.equal(tokenError.message.includes('eyJ'), false);
});

test('parseServiceAccountJson accepts raw JSON, base64 and objects, rejecting malformed input safely', () => {
  const { json, privateKey } = makeServiceAccount();
  assert.equal(parseServiceAccountJson(json).client_email, 'zlambda-auth@example.iam.gserviceaccount.com');
  assert.equal(parseServiceAccountJson(Buffer.from(json).toString('base64')).private_key, privateKey);
  assert.equal(
    parseServiceAccountJson({ client_email: 'a@b.c', private_key: 'key-placeholder' }).client_email,
    'a@b.c',
  );
  for (const bad of ['', 'not-json-or-base64', '{}', '[]', null, undefined, 42,
    JSON.stringify({ client_email: 'a@b.c' }),
    JSON.stringify({ private_key: 'secret-key-placeholder' })]) {
    assert.throws(() => parseServiceAccountJson(bad), /GOOGLE_SERVICE_ACCOUNT_JSON/);
  }
});
