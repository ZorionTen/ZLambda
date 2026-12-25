import test from 'node:test';
import assert from 'node:assert/strict';
import { FirestoreCompat, FirestoreCompatError } from '../src/firestore-compat.js';
import { FirestoreHttpError } from '../src/firestore.js';
import { createFakeFirestore } from '../test-helpers/fake-firestore.js';

const quietLogger = { log() {}, error() {}, warn() {} };
const PREFIX = 'projects/demo-agentdm/databases/(default)/documents';
const WIRE = {
  string: (v) => ({ stringValue: v }),
  int: (v) => ({ integerValue: String(v) }),
  bool: (v) => ({ booleanValue: v }),
  ts: (v) => ({ timestampValue: v }),
};

function setup() {
  const fake = createFakeFirestore();
  const compat = new FirestoreCompat({ firestore: fake, logger: quietLogger });
  return { fake, compat };
}

test('FirestoreCompat returns Firestore error shapes and validates arguments', async () => {
  const { fake, compat } = setup();
  await assert.rejects(
    () => compat.getDocument({ collection: 'clients', docId: 'missing', prefix: PREFIX }),
    (err) => err instanceof FirestoreCompatError && err.statusCode === 404 && err.firestoreStatus === 'NOT_FOUND',
  );
  await assert.rejects(
    () => compat.patchDocument({ collection: 'clients', docId: 'a', body: null, prefix: PREFIX }),
    (err) => err.statusCode === 400 && err.firestoreStatus === 'INVALID_ARGUMENT',
  );
  await assert.rejects(
    () => compat.patchDocument({ collection: 'clients', docId: 'a', body: { fields: [] }, prefix: PREFIX }),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    () => compat.getDocument({ collection: 'bad/name', docId: 'a', prefix: PREFIX }),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    () => compat.listDocuments({ collection: 'clients', pageSize: 0, prefix: PREFIX }),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    () => compat.listDocuments({ collection: 'clients', pageSize: 1001, prefix: PREFIX }),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    () => compat.runQuery({ structuredQuery: {}, prefix: PREFIX }),
    (err) => err.statusCode === 400 && err.firestoreStatus === 'INVALID_ARGUMENT',
  );

  const original = fake.getDocument;
  fake.getDocument = async () => {
    throw new FirestoreHttpError(503, 'Service unavailable', 'UNAVAILABLE');
  };
  await assert.rejects(
    () => compat.getDocument({ collection: 'clients', docId: 'a', prefix: PREFIX }),
    (err) => err.statusCode === 503 && err.firestoreStatus === 'UNAVAILABLE',
  );
  fake.getDocument = async () => {
    throw new FirestoreHttpError(429, 'Quota exceeded', 'RESOURCE_EXHAUSTED');
  };
  await assert.rejects(
    () => compat.getDocument({ collection: 'clients', docId: 'a', prefix: PREFIX }),
    (err) => err.statusCode === 429 && err.firestoreStatus === 'RESOURCE_EXHAUSTED',
  );
  fake.getDocument = original;
});

test('FirestoreCompat patch, masks, preconditions, delete, list and runQuery', async () => {
  const { compat } = setup();

  // Missing document GET -> 404; PATCH creates (upsert).
  const created = await compat.patchDocument({
    collection: 'clients',
    docId: 'c1',
    body: {
      fields: {
        name: WIRE.string('Alice'),
        n: WIRE.int(1),
        last_seen: WIRE.ts('2026-01-02T03:04:05.000Z'),
      },
    },
    prefix: PREFIX,
  });
  assert.equal(created.name, `${PREFIX}/clients/c1`);
  assert.deepEqual(created.fields, {
    name: WIRE.string('Alice'),
    n: WIRE.int(1),
    last_seen: WIRE.ts('2026-01-02T03:04:05.000Z'),
  });
  assert.equal(typeof created.updateTime, 'string');
  const got = await compat.getDocument({ collection: 'clients', docId: 'c1', prefix: PREFIX });
  assert.deepEqual(got, created);

  // exists=false on existing -> 409 ALREADY_EXISTS; exists=true on missing -> 404 NOT_FOUND.
  await assert.rejects(
    () => compat.patchDocument({
      collection: 'clients',
      docId: 'c1',
      body: { fields: { name: WIRE.string('X') } },
      exists: false,
      prefix: PREFIX,
    }),
    (err) => err.statusCode === 409 && err.firestoreStatus === 'ALREADY_EXISTS',
  );
  await assert.rejects(
    () => compat.patchDocument({
      collection: 'clients',
      docId: 'missing',
      body: { fields: { name: WIRE.string('X') } },
      exists: true,
      prefix: PREFIX,
    }),
    (err) => err.statusCode === 404 && err.firestoreStatus === 'NOT_FOUND',
  );

  // updateMask merges only named fields and removes masked fields absent from incoming.
  const masked = await compat.patchDocument({
    collection: 'clients',
    docId: 'c1',
    body: { fields: { n: WIRE.int(2) } },
    updateMask: ['n'],
    exists: true,
    prefix: PREFIX,
  });
  assert.deepEqual(masked.fields, {
    name: WIRE.string('Alice'),
    n: WIRE.int(2),
    last_seen: WIRE.ts('2026-01-02T03:04:05.000Z'),
  });
  const maskDelete = await compat.patchDocument({
    collection: 'clients',
    docId: 'c1',
    body: { fields: { n: WIRE.int(3) } },
    updateMask: ['n', 'name'],
    prefix: PREFIX,
  });
  assert.deepEqual(maskDelete.fields, {
    n: WIRE.int(3),
    last_seen: WIRE.ts('2026-01-02T03:04:05.000Z'),
  });

  // No updateMask replaces all fields.
  const replaced = await compat.patchDocument({
    collection: 'clients',
    docId: 'c1',
    body: { fields: { other: WIRE.string('only') } },
    prefix: PREFIX,
  });
  assert.deepEqual(replaced.fields, { other: WIRE.string('only') });

  // updateTime precondition: matching value succeeds and rotates; stale value -> 409 FAILED_PRECONDITION.
  const before = await compat.getDocument({ collection: 'clients', docId: 'c1', prefix: PREFIX });
  const approved = await compat.patchDocument({
    collection: 'clients',
    docId: 'c1',
    body: { fields: { other: WIRE.string('v2') } },
    updateMask: ['other'],
    updateTime: before.updateTime,
    prefix: PREFIX,
  });
  assert.notEqual(approved.updateTime, before.updateTime);
  await assert.rejects(
    () => compat.patchDocument({
      collection: 'clients',
      docId: 'c1',
      body: { fields: { other: WIRE.string('v3') } },
      updateTime: before.updateTime,
      prefix: PREFIX,
    }),
    (err) => err.statusCode === 409 && err.firestoreStatus === 'FAILED_PRECONDITION',
  );
  await assert.rejects(
    () => compat.patchDocument({
      collection: 'clients',
      docId: 'missing',
      body: { fields: {} },
      updateTime: before.updateTime,
      prefix: PREFIX,
    }),
    (err) => err.statusCode === 409 && err.firestoreStatus === 'FAILED_PRECONDITION',
  );

  // Document list pagination.
  for (let i = 2; i <= 5; i += 1) {
    await compat.patchDocument({
      collection: 'clients',
      docId: `c${i}`,
      body: { fields: { n: WIRE.int(i) } },
      prefix: PREFIX,
    });
  }
  const page1 = await compat.listDocuments({ collection: 'clients', pageSize: 2, prefix: PREFIX });
  assert.equal(page1.documents.length, 2);
  assert.ok(page1.nextPageToken);
  assert.equal(page1.documents[0].name.startsWith(`${PREFIX}/clients/`), true);
  const page2 = await compat.listDocuments({
    collection: 'clients',
    pageSize: 2,
    pageToken: page1.nextPageToken,
    prefix: PREFIX,
  });
  assert.equal(page2.documents.length, 2);
  assert.notEqual(page2.documents[0].name, page1.documents[0].name);

  // runQuery EQUAL filter + limit, with names rewritten.
  const rows = await compat.runQuery({
    structuredQuery: {
      from: [{ collectionId: 'clients' }],
      where: { fieldFilter: { field: { fieldPath: 'n' }, op: 'EQUAL', value: { integerValue: '3' } } },
      limit: 5,
    },
    prefix: PREFIX,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].document.name, `${PREFIX}/clients/c3`);
  assert.equal(rows[0].document.fields.n.integerValue, '3');
  assert.equal(Array.isArray(rows[0].document.fields), false);

  // Delete existing then missing.
  assert.deepEqual(await compat.deleteDocument({ collection: 'clients', docId: 'c1' }), {});
  await assert.rejects(
    () => compat.getDocument({ collection: 'clients', docId: 'c1', prefix: PREFIX }),
    (err) => err.statusCode === 404,
  );
  await assert.rejects(
    () => compat.deleteDocument({ collection: 'clients', docId: 'c1' }),
    (err) => err.statusCode === 404 && err.firestoreStatus === 'NOT_FOUND',
  );
});

test('FirestoreCompat supports an AgentDM-like pairing/approval/revocation sequence', async () => {
  const { compat } = setup();
  const clientId = '601236342';

  // Client doc create (exists=false) then GET.
  await compat.patchDocument({
    collection: 'clients',
    docId: clientId,
    body: {
      fields: {
        name: WIRE.string('AgentDM Desktop'),
        token_hash: WIRE.string('client-token-hash'),
        created_at: WIRE.ts('2026-01-01T00:00:00.000Z'),
      },
    },
    exists: false,
    prefix: PREFIX,
  });
  const clientDoc = await compat.getDocument({ collection: 'clients', docId: clientId, prefix: PREFIX });
  assert.equal(clientDoc.name, `${PREFIX}/clients/${clientId}`);
  assert.equal(clientDoc.fields.name.stringValue, 'AgentDM Desktop');
  const clients = await compat.listDocuments({ collection: 'clients', pageSize: 300, prefix: PREFIX });
  assert.equal(clients.documents.length, 1);

  // Pairing created pending, then queried by user_code.
  await compat.patchDocument({
    collection: 'pairings',
    docId: 'pair-1',
    body: {
      fields: {
        user_code: WIRE.string('ABC-123'),
        client_id: WIRE.string(clientId),
        status: WIRE.string('pending'),
        expires_at: WIRE.ts('2026-01-01T00:10:00.000Z'),
      },
    },
    exists: false,
    prefix: PREFIX,
  });
  const pairingRows = await compat.runQuery({
    structuredQuery: {
      from: [{ collectionId: 'pairings' }],
      where: {
        fieldFilter: { field: { fieldPath: 'user_code' }, op: 'EQUAL', value: WIRE.string('ABC-123') },
      },
      limit: 1,
    },
    prefix: PREFIX,
  });
  assert.equal(pairingRows.length, 1);
  const pairing = pairingRows[0].document;
  assert.equal(pairing.name, `${PREFIX}/pairings/pair-1`);

  // Approve using the updateTime precondition obtained from the query.
  const approved = await compat.patchDocument({
    collection: 'pairings',
    docId: 'pair-1',
    body: {
      fields: {
        status: WIRE.string('approved'),
        agent_id: WIRE.string('agent-1'),
        approved_at: WIRE.ts('2026-01-01T00:01:00.000Z'),
      },
    },
    updateMask: ['status', 'agent_id', 'approved_at'],
    updateTime: pairing.updateTime,
    prefix: PREFIX,
  });
  assert.equal(approved.fields.status.stringValue, 'approved');
  assert.equal(approved.fields.user_code.stringValue, 'ABC-123');
  assert.equal(approved.fields.agent_id.stringValue, 'agent-1');
  assert.notEqual(approved.updateTime, pairing.updateTime);
  // Re-approving with the stale updateTime fails 409 FAILED_PRECONDITION.
  await assert.rejects(
    () => compat.patchDocument({
      collection: 'pairings',
      docId: 'pair-1',
      body: { fields: { status: WIRE.string('approved') } },
      updateMask: ['status'],
      updateTime: pairing.updateTime,
      prefix: PREFIX,
    }),
    (err) => err.statusCode === 409 && err.firestoreStatus === 'FAILED_PRECONDITION',
  );

  // Agent doc created and queried by token_hash.
  await compat.patchDocument({
    collection: 'agents',
    docId: 'agent-1',
    body: {
      fields: {
        token_hash: WIRE.string('agent-token-hash'),
        client_id: WIRE.string(clientId),
        revoked: WIRE.bool(false),
      },
    },
    exists: false,
    prefix: PREFIX,
  });
  const agentRows = await compat.runQuery({
    structuredQuery: {
      from: [{ collectionId: 'agents' }],
      where: {
        fieldFilter: { field: { fieldPath: 'token_hash' }, op: 'EQUAL', value: WIRE.string('agent-token-hash') },
      },
      limit: 10,
    },
    prefix: PREFIX,
  });
  assert.equal(agentRows.length, 1);
  assert.equal(agentRows[0].document.name, `${PREFIX}/agents/agent-1`);
  assert.equal(agentRows[0].document.fields.revoked.booleanValue, false);
  const agents = await compat.listDocuments({ collection: 'agents', prefix: PREFIX });
  assert.equal(agents.documents.length, 1);

  // Revoke using exists=true + updateMask.
  const revoked = await compat.patchDocument({
    collection: 'agents',
    docId: 'agent-1',
    body: { fields: { revoked: WIRE.bool(true) } },
    updateMask: ['revoked'],
    exists: true,
    prefix: PREFIX,
  });
  assert.equal(revoked.fields.revoked.booleanValue, true);
  assert.equal(revoked.fields.token_hash.stringValue, 'agent-token-hash');
  await assert.rejects(
    () => compat.patchDocument({
      collection: 'agents',
      docId: 'missing-agent',
      body: { fields: { revoked: WIRE.bool(true) } },
      exists: true,
      prefix: PREFIX,
    }),
    (err) => err.statusCode === 404 && err.firestoreStatus === 'NOT_FOUND',
  );

  // Delete pairing; subsequent GET and DELETE are 404.
  assert.deepEqual(await compat.deleteDocument({ collection: 'pairings', docId: 'pair-1' }), {});
  await assert.rejects(
    () => compat.getDocument({ collection: 'pairings', docId: 'pair-1', prefix: PREFIX }),
    (err) => err.statusCode === 404 && err.firestoreStatus === 'NOT_FOUND',
  );
  await assert.rejects(
    () => compat.deleteDocument({ collection: 'pairings', docId: 'pair-1' }),
    (err) => err.statusCode === 404,
  );
});

test('FirestoreCompat scopes facade to allowed root collections and denies auth/provider collections', async () => {
  const { fake, compat } = setup();
  fake.seedDoc('zlambda_auth_users/user@example.com', { id: 'user@example.com', passwordHash: 'hash' });
  fake.seedDoc('zlambda_auth_sessions/tokenhash', { tokenHash: 'tokenhash', userId: 'user@example.com' });
  fake.seedDoc('zlambda_databases/app', { slug: 'app', name: 'App', apiKeyHash: 'h' });
  fake.seedDoc('zdb_app__items/row1', { name: 'secret-row' });
  fake.seedDoc('clients/c1', { name: 'AgentDM' });

  const denied = [
    'zlambda_auth_users',
    'zlambda_auth_sessions',
    'zlambda_databases',
    'zdb_app__items',
    'zdb_test__t',
    'zlambda_custom',
    'other',
    'Clients',
  ];
  const snapshotStats = () => JSON.stringify({
    get: fake.stats.getDocument,
    set: fake.stats.setDocument,
    del: fake.stats.deleteDocument,
    list: fake.stats.listDocuments,
    run: fake.stats.runQuery,
  });
  const beforeStats = snapshotStats();
  for (const collection of denied) {
    const attempts = [
      () => compat.getDocument({ collection, docId: 'x', prefix: PREFIX }),
      () => compat.patchDocument({ collection, docId: 'x', body: { fields: { a: WIRE.string('b') } }, prefix: PREFIX }),
      () => compat.deleteDocument({ collection, docId: 'x' }),
      () => compat.listDocuments({ collection, prefix: PREFIX }),
      () => compat.runQuery({
        structuredQuery: { from: [{ collectionId: collection }], limit: 10 },
        prefix: PREFIX,
      }),
    ];
    for (const attempt of attempts) {
      await assert.rejects(
        attempt,
        (err) => err instanceof FirestoreCompatError && err.statusCode === 403 && err.firestoreStatus === 'PERMISSION_DENIED',
        `expected 403 for ${collection}`,
      );
    }
  }
  assert.equal(snapshotStats(), beforeStats, 'denied collections must be rejected before touching Firestore');

  // Allowed collections still work.
  const doc = await compat.getDocument({ collection: 'clients', docId: 'c1', prefix: PREFIX });
  assert.equal(doc.fields.name.stringValue, 'AgentDM');
  const listed = await compat.listDocuments({ collection: 'clients', prefix: PREFIX });
  assert.equal(listed.documents.length, 1);
  const rows = await compat.runQuery({
    structuredQuery: {
      from: [{ collectionId: 'clients' }],
      where: { fieldFilter: { field: { fieldPath: 'name' }, op: 'EQUAL', value: WIRE.string('AgentDM') } },
    },
    prefix: PREFIX,
  });
  assert.equal(rows.length, 1);

  // Custom allowlist cannot enable zlambda_/zdb_ prefixed collections.
  const custom = new FirestoreCompat({
    firestore: fake,
    logger: quietLogger,
    allowedCollections: ['clients', 'custom', 'zlambda_auth_users', 'zdb_custom'],
  });
  const customDoc = await custom.patchDocument({
    collection: 'custom',
    docId: 'c1',
    body: { fields: { a: WIRE.string('b') } },
    prefix: PREFIX,
  });
  assert.equal(customDoc.name, `${PREFIX}/custom/c1`);
  await assert.rejects(
    () => custom.getDocument({ collection: 'pairings', docId: 'p1', prefix: PREFIX }),
    (err) => err.statusCode === 403 && err.firestoreStatus === 'PERMISSION_DENIED',
  );
  await assert.rejects(
    () => custom.getDocument({ collection: 'zlambda_auth_users', docId: 'user@example.com', prefix: PREFIX }),
    (err) => err.statusCode === 403,
  );
  await assert.rejects(
    () => custom.listDocuments({ collection: 'zdb_custom', prefix: PREFIX }),
    (err) => err.statusCode === 403,
  );
  // runQuery validates every from entry (allowed first + denied second is rejected).
  await assert.rejects(
    () => custom.runQuery({
      structuredQuery: {
        from: [{ collectionId: 'clients' }, { collectionId: 'zlambda_auth_users' }],
      },
      prefix: PREFIX,
    }),
    (err) => err.statusCode === 403 && err.firestoreStatus === 'PERMISSION_DENIED',
  );
  // Invalid collection segments are 400 INVALID_ARGUMENT.
  await assert.rejects(
    () => compat.getDocument({ collection: 'clients/sub', docId: 'x', prefix: PREFIX }),
    (err) => err.statusCode === 400 && err.firestoreStatus === 'INVALID_ARGUMENT',
  );
});
