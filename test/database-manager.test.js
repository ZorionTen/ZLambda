import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseManager, parseApiKey } from '../src/database-manager.js';
import { FirestoreHttpError } from '../src/firestore.js';
import { DbTelemetry } from '../src/db-telemetry.js';
import { createFakeFirestore } from '../test-helpers/fake-firestore.js';

const quietLogger = { log() {}, error() {}, warn() {} };

function makeManager(fake = createFakeFirestore()) {
  const manager = new DatabaseManager({ config: {}, firestore: fake, logger: quietLogger });
  return { manager, fake };
}

test('DatabaseManager manages logical databases, API keys and rotation', async () => {
  const { manager, fake } = makeManager();
  const created = await manager.createDatabase({ name: 'My App' });
  assert.equal(created.database.slug, 'my-app');
  assert.equal(created.database.name, 'My App');
  assert.match(created.database.apiKey, /^zdb_my-app\.[A-Za-z0-9_-]{16,}$/);
  assert.deepEqual(created.database.urls, { api: '/db/v1', publicUrlBase: '/db/v1' });
  assert.ok(!Number.isNaN(Date.parse(created.database.createdAt)));

  const meta = fake.docs.get('mem://documents/zlambda_databases/my-app');
  assert.equal(meta.slug, 'my-app');
  assert.equal(meta.name, 'My App');
  assert.match(meta.apiKeyHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(meta).includes(created.database.apiKey), false);

  await assert.rejects(
    () => manager.createDatabase({ name: 'Duplicate', slug: 'my-app' }),
    (err) => err.statusCode === 409,
  );
  for (const bad of [
    { name: '' },
    { name: 'x'.repeat(81) },
    { name: 'Bad\nName' },
    { name: 'OK', slug: 'Bad Slug' },
    { name: 'OK', slug: '_bad' },
  ]) {
    await assert.rejects(() => manager.createDatabase(bad), (err) => err.statusCode === 400);
  }
  const custom = await manager.createDatabase({ name: 'Second', slug: 'second_1' });
  assert.equal(custom.database.slug, 'second_1');

  const listed = await manager.listDatabases();
  assert.deepEqual(listed.databases.map((d) => d.slug), ['my-app', 'second_1']);
  assert.equal(JSON.stringify(listed).includes('apiKey'), false);
  assert.equal(JSON.stringify(listed).includes(meta.apiKeyHash), false);

  assert.deepEqual(await manager.authenticateApiKey(created.database.apiKey), { slug: 'my-app' });
  assert.equal(await manager.authenticateApiKey('zdb_my-app_wrong'), null);
  assert.equal(await manager.authenticateApiKey('zdb_my-app_1234567890abcdef'), null);
  assert.equal(await manager.authenticateApiKey('zdb_missing_key'), null);
  assert.equal(await manager.authenticateApiKey('not-a-key'), null);
  assert.equal(await manager.authenticateApiKey(null), null);
  assert.equal(await manager.authenticateApiKey(`${created.database.apiKey}x`), null);

  const rotated = await manager.rotateApiKey('my-app');
  assert.equal(rotated.slug, 'my-app');
  assert.match(rotated.apiKey, /^zdb_my-app\.[A-Za-z0-9_-]{16,}$/);
  assert.notEqual(rotated.apiKey, created.database.apiKey);
  assert.equal(await manager.authenticateApiKey(created.database.apiKey), null);
  assert.deepEqual(await manager.authenticateApiKey(rotated.apiKey), { slug: 'my-app' });
  await assert.rejects(() => manager.rotateApiKey('missing'), (err) => err.statusCode === 404);

  const deleted = await manager.deleteDatabase('my-app');
  assert.deepEqual(deleted, { deleted: true, slug: 'my-app' });
  assert.equal(await manager.authenticateApiKey(rotated.apiKey), null);
  await assert.rejects(() => manager.deleteDatabase('my-app'), (err) => err.statusCode === 404);
  await assert.rejects(() => manager.listTables('my-app'), (err) => err.statusCode === 404);
});

test('DatabaseManager creates, lists and drops tables with validation and row cleanup', async () => {
  const { manager, fake } = makeManager();
  await manager.createDatabase({ name: 'App', slug: 'app' });
  const { table } = await manager.createTable('app', {
    name: 'items',
    columns: [
      { name: 'id' },
      { name: 'name', type: 'TEXT' },
      { name: 'score', type: 'NUMBER' },
    ],
  });
  assert.equal(table.name, 'items');
  assert.equal(table.columns.length, 3);
  assert.equal(table.columns[1].type, 'TEXT');

  await assert.rejects(
    () => manager.createTable('app', { name: 'items', columns: [{ name: 'id' }] }),
    (err) => err.statusCode === 409,
  );
  for (const bad of [
    { name: 'Bad', columns: [] },
    { name: '1bad', columns: [] },
    { name: 'x'.repeat(49), columns: [] },
    { name: 'tools', columns: [{ name: 'bad-name' }] },
    { name: 'tools', columns: [{ name: '_hidden' }] },
    { name: 'tools', columns: [{ name: 'a' }, { name: 'a' }] },
    { name: 'tools', columns: Array.from({ length: 65 }, (_, i) => ({ name: `c${i}` })) },
    { name: 'tools', columns: 'nope' },
  ]) {
    await assert.rejects(() => manager.createTable('app', bad), (err) => err.statusCode === 400, JSON.stringify(bad).slice(0, 60));
  }
  await manager.createTable('app', { name: 'freeform' });
  const listed = await manager.listTables('app');
  assert.deepEqual(listed.tables.map((t) => t.name), ['freeform', 'items']);
  assert.deepEqual(listed.tables.find((t) => t.name === 'freeform').columns, []);

  await manager.insertRows('app', 'freeform', [{ arbitrary: 1, ok: true }, { nested: { a: [1, 2] } }]);
  assert.equal(fake.dump('zdb_app__freeform').length, 2);

  await assert.rejects(() => manager.dropTable('app', 'missing'), (err) => err.statusCode === 404);
  assert.deepEqual(await manager.dropTable('app', 'missing', { ifExists: true }), {
    dropped: false,
    table: 'missing',
  });
  const dropped = await manager.dropTable('app', 'freeform');
  assert.deepEqual(dropped, { dropped: true, table: 'freeform' });
  assert.equal(fake.dump('zdb_app__freeform').length, 0);
  assert.equal(fake.dump('zlambda_databases/app/tables').length, 1);
});

test('DatabaseManager inserts, queries, updates and deletes rows', async () => {
  const { manager, fake } = makeManager();
  await manager.createDatabase({ name: 'App', slug: 'app' });
  await manager.createTable('app', {
    name: 'people',
    columns: [{ name: 'id' }, { name: 'name' }, { name: 'score' }],
  });

  const one = await manager.insertRows('app', 'people', { id: 1, name: 'Alice', score: 10 });
  assert.equal(one.inserted, 1);
  assert.equal(one.ids.length, 1);
  const many = await manager.insertRows('app', 'people', [
    { id: 2, name: 'Bob', score: 20 },
    { id: 3, name: 'Cara', score: 20 },
    { id: 4, name: 'Dan', score: 5 },
  ]);
  assert.equal(many.inserted, 3);

  for (const bad of [
    [],
    'row',
    [{ id: 1, name: 'x', extra: 1 }],
    [{ _id: 'x' }],
    [{ id: 1, name: 'x', score: undefined }],
    [{ id: 1, name: undefined }],
    Array.from({ length: 501 }, () => ({ id: 1 })),
  ]) {
    await assert.rejects(() => manager.insertRows('app', 'people', bad), (err) => err.statusCode === 400);
  }

  const all = await manager.listRows('app', 'people', { orderBy: 'id' });
  assert.equal(all.rows.length, 4);
  assert.equal(all.limit, 100);
  assert.equal(all.offset, 0);
  assert.equal(all.rows[0].name, 'Alice');
  assert.equal(typeof all.rows[0]._id, 'string');

  const desc = await manager.listRows('app', 'people', { orderBy: 'score', order: 'desc', limit: 2, offset: 1 });
  assert.deepEqual(desc.rows.map((r) => r.name), ['Cara', 'Alice']);
  assert.equal(desc.limit, 2);
  assert.equal(desc.offset, 1);

  const filtered = await manager.listRows('app', 'people', { where: { score: 20, name: 'Bob' } });
  assert.equal(filtered.rows.length, 1);
  assert.equal(filtered.rows[0].id, 2);
  assert.equal(filtered.rows[0].score, 20);

  for (const opts of [
    { where: { nope: 1 } },
    { orderBy: 'nope' },
    { orderBy: 'name', order: 'sideways' },
    { limit: 1001 },
    { limit: -1 },
    { offset: -2 },
    { limit: 1.5 },
  ]) {
    await assert.rejects(() => manager.listRows('app', 'people', opts), (err) => err.statusCode === 400, JSON.stringify(opts));
  }

  const rowId = one.ids[0];
  const got = await manager.getRow('app', 'people', rowId);
  assert.equal(got.row._id, rowId);
  assert.equal(got.row.name, 'Alice');
  await assert.rejects(() => manager.getRow('app', 'people', 'missing-id'), (err) => err.statusCode === 404);
  await assert.rejects(() => manager.getRow('app', 'people', 'bad/id'), (err) => err.statusCode === 400);

  const patched = await manager.updateRow('app', 'people', rowId, { score: 99 });
  assert.equal(patched.row.score, 99);
  assert.equal(patched.row.name, 'Alice');
  assert.equal((await manager.getRow('app', 'people', rowId)).row.score, 99);
  await assert.rejects(() => manager.updateRow('app', 'people', rowId, {}), (err) => err.statusCode === 400);
  await assert.rejects(() => manager.updateRow('app', 'people', rowId, { nope: 1 }), (err) => err.statusCode === 400);
  await assert.rejects(() => manager.updateRow('app', 'people', 'missing-id', { score: 1 }), (err) => err.statusCode === 404);

  const updated = await manager.updateRows('app', 'people', { where: { score: 20 }, set: { score: 50 } });
  assert.deepEqual(updated, { updated: 2 });
  assert.deepEqual(
    (await manager.listRows('app', 'people', { where: { score: 50 }, orderBy: 'id' })).rows.map((r) => r.name),
    ['Bob', 'Cara'],
  );
  await assert.rejects(() => manager.updateRows('app', 'people', { where: {}, set: { score: 1 } }), (err) => err.statusCode === 400);
  await assert.rejects(() => manager.updateRows('app', 'people', { where: { id: 1 }, set: {} }), (err) => err.statusCode === 400);

  const deletedRows = await manager.deleteRows('app', 'people', { where: { score: 50 } });
  assert.deepEqual(deletedRows, { deleted: 2 });
  const remaining = await manager.listRows('app', 'people', { orderBy: 'id' });
  assert.deepEqual(remaining.rows.map((r) => r.name), ['Alice', 'Dan']);

  const deleted = await manager.deleteRow('app', 'people', rowId);
  assert.deepEqual(deleted, { deleted: true, id: rowId });
  await assert.rejects(() => manager.deleteRow('app', 'people', rowId), (err) => err.statusCode === 404);

  // Rows persist in Firestore and are visible to a new manager instance.
  const { manager: manager2 } = makeManager(fake);
  const fresh = await manager2.listRows('app', 'people');
  assert.equal(fresh.rows.length, 1);
  assert.equal(fresh.rows[0].name, 'Dan');
});

test('DatabaseManager handles empty rows, concurrent inserts and Firestore errors', async () => {
  const { manager, fake } = makeManager();
  await manager.createDatabase({ name: 'App', slug: 'app' });
  await manager.createTable('app', { name: 'notes' });
  const empty = await manager.insertRows('app', 'notes', {});
  assert.equal(empty.inserted, 1);
  const listed = await manager.listRows('app', 'notes');
  assert.equal(listed.rows.length, 1);
  assert.deepEqual(Object.keys(listed.rows[0]), ['_id']);

  const inserted = await Promise.all(
    Array.from({ length: 6 }, (_, i) => manager.insertRows('app', 'notes', { n: i })),
  );
  assert.equal(inserted.length, 6);
  assert.equal((await manager.listRows('app', 'notes')).rows.length, 7);

  const originalCommit = fake.commitAll.bind(fake);
  fake.commitAll = async () => {
    throw new FirestoreHttpError(503, 'Service unavailable', 'UNAVAILABLE');
  };
  await assert.rejects(
    () => manager.insertRows('app', 'notes', { n: 99 }),
    (err) => err.statusCode === 502 && /Failed to insert rows/.test(err.message),
  );
  fake.commitAll = originalCommit;

  await assert.rejects(() => manager.insertRows('missing', 'notes', { n: 1 }), (err) => err.statusCode === 404);
  await assert.rejects(() => manager.listRows('app', 'missing'), (err) => err.statusCode === 404);

  // Deleting a database drops its tables and rows.
  await manager.createTable('app', { name: 'temp' });
  await manager.insertRows('app', 'temp', { a: 1 });
  await manager.deleteDatabase('app');
  assert.equal(fake.dump('zdb_app__notes').length, 0);
  assert.equal(fake.dump('zdb_app__temp').length, 0);
  assert.equal(fake.dump('zlambda_databases').length, 0);
});


test('DbTelemetry snapshot has exact shape, counters and rounding', () => {
  const clock = { value: 1000 };
  const telemetry = new DbTelemetry({ ttlMs: 500, maxEntries: 10, now: () => clock.value });
  const empty = telemetry.snapshot();
  assert.deepEqual(Object.keys(empty).sort(), [
    'cache', 'errors', 'firestore', 'latency', 'operations', 'requests', 'startedAt', 'uptimeSeconds',
  ]);
  assert.equal(empty.requests, 0);
  assert.equal(empty.errors, 0);
  assert.deepEqual(empty.cache, { hits: 0, misses: 0, hitRate: 0, entries: 0, maxEntries: 10, ttlMs: 500 });
  assert.deepEqual(empty.firestore, { reads: 0, writes: 0, total: 0 });
  assert.deepEqual(empty.latency, { avgMs: 0, maxMs: 0, totalMs: 0 });
  assert.deepEqual(empty.operations, {});
  assert.equal(empty.uptimeSeconds, 0);
  assert.equal(empty.startedAt, new Date(1000).toISOString());

  telemetry.recordRequest('rows.list', 10.123, true);
  telemetry.recordRequest('rows.list', 5.5, false);
  telemetry.recordRequest('auth', 1, false);
  telemetry.recordRequest('', 0, true);
  telemetry.recordCacheHit();
  telemetry.recordCacheMiss();
  telemetry.recordCacheHit();
  telemetry.setCacheEntries(3);
  telemetry.recordFirestore('read');
  telemetry.recordFirestore('write');
  telemetry.recordFirestore('read');
  clock.value += 2500;

  const snap = telemetry.snapshot();
  assert.equal(snap.requests, 4);
  assert.equal(snap.errors, 2);
  assert.equal(snap.cache.hits, 2);
  assert.equal(snap.cache.misses, 1);
  assert.ok(Math.abs(snap.cache.hitRate - 2 / 3) < 1e-9);
  assert.equal(snap.cache.entries, 3);
  assert.equal(snap.cache.maxEntries, 10);
  assert.equal(snap.cache.ttlMs, 500);
  assert.deepEqual(snap.firestore, { reads: 2, writes: 1, total: 3 });
  assert.equal(snap.latency.totalMs, 16.62);
  assert.equal(snap.latency.maxMs, 10.12);
  assert.equal(snap.latency.avgMs, 4.16);
  assert.deepEqual(snap.operations['rows.list'], { calls: 2, errors: 1, avgMs: 7.81, maxMs: 10.12 });
  assert.deepEqual(snap.operations.auth, { calls: 1, errors: 1, avgMs: 1, maxMs: 1 });
  assert.deepEqual(snap.operations.other, { calls: 1, errors: 0, avgMs: 0, maxMs: 0 });
  assert.equal(snap.uptimeSeconds, 2.5);
  assert.equal(snap.startedAt, new Date(1000).toISOString());
});

test('DatabaseManager caches reads with canonical keys, TTL expiry and row/table/DB invalidation', async () => {
  const fake = createFakeFirestore();
  let clock = 1_700_000_000_000;
  const telemetry = new DbTelemetry({ ttlMs: 10000, maxEntries: 100, now: () => clock });
  fake.onRequest = null;
  const manager = new DatabaseManager({
    config: { dbCacheTtlMs: 10000, dbCacheMaxEntries: 100 },
    firestore: fake,
    logger: quietLogger,
    telemetry,
    now: () => clock,
  });
  assert.equal(manager.getTelemetry().cache.ttlMs, 10000);

  await manager.createDatabase({ name: 'App', slug: 'app' });
  await manager.createTable('app', {
    name: 'items',
    columns: [{ name: 'id' }, { name: 'name' }, { name: 'group' }],
  });
  const inserted = await manager.insertRows('app', 'items', [
    { id: 1, name: 'x', group: 'a' },
    { id: 2, name: 'y', group: 'a' },
  ]);
  const row1 = inserted.ids[0];

  // listRows cache with canonical where key ordering (keys sorted in cache key).
  const runBefore = fake.stats.runQuery;
  const first = await manager.listRows('app', 'items', { where: { name: 'x', group: 'a' } });
  assert.equal(first.rows.length, 1);
  assert.equal(fake.stats.runQuery, runBefore + 1);
  const second = await manager.listRows('app', 'items', { where: { group: 'a', name: 'x' } });
  assert.deepEqual(second, first);
  assert.equal(fake.stats.runQuery, runBefore + 1, 'second identical query should hit row cache');
  // Returned cached values are clones (mutating result does not corrupt cache).
  second.rows[0].name = 'mutated';
  const third = await manager.listRows('app', 'items', { where: { name: 'x', group: 'a' } });
  assert.equal(third.rows[0].name, 'x');
  // runStructuredQuery shares listRows/cache.
  await manager.runStructuredQuery('app', 'items', { where: { name: 'x', group: 'a' } });
  assert.equal(fake.stats.runQuery, runBefore + 1);
  let snap = manager.getTelemetry();
  assert.ok(snap.cache.hits >= 2);
  assert.ok(snap.cache.misses >= 1);

  // getRow cached.
  const getBefore = fake.stats.getDocument;
  const got = await manager.getRow('app', 'items', row1);
  assert.equal(fake.stats.getDocument, getBefore + 1);
  const gotAgain = await manager.getRow('app', 'items', row1);
  assert.deepEqual(gotAgain, got);
  assert.equal(fake.stats.getDocument, getBefore + 1);

  // TTL expiry triggers a fresh Firestore read.
  clock += 10001;
  await manager.listRows('app', 'items', { where: { name: 'x', group: 'a' } });
  assert.equal(fake.stats.runQuery, runBefore + 2);
  await manager.getRow('app', 'items', row1);
  // After TTL expiry, dbmeta + tablemeta were refetched by listRows and the row cache is cold.
  assert.equal(fake.stats.getDocument, getBefore + 4);

  // Row mutations invalidate rows and row caches.
  let before = fake.stats.runQuery;
  await manager.listRows('app', 'items', { orderBy: 'id' });
  await manager.listRows('app', 'items', { orderBy: 'id' });
  assert.equal(fake.stats.runQuery, before + 1);
  await manager.insertRows('app', 'items', { id: 3, name: 'z', group: 'b' });
  await manager.listRows('app', 'items', { orderBy: 'id' });
  assert.equal(fake.stats.runQuery, before + 2);

  before = fake.stats.getDocument;
  await manager.getRow('app', 'items', row1);
  await manager.getRow('app', 'items', row1);
  assert.equal(fake.stats.getDocument, before + 1);
  const updated = await manager.updateRow('app', 'items', row1, { name: 'x2' });
  assert.equal(updated.row.name, 'x2');
  const afterUpdate = await manager.getRow('app', 'items', row1);
  assert.equal(afterUpdate.row.name, 'x2');
  // before+1: getRow refill after insertRows invalidation; +1 updateRow read; +1 getRow after invalidation.
  assert.equal(fake.stats.getDocument, before + 3);

  await manager.updateRows('app', 'items', { where: { group: 'a' }, set: { group: 'b' } });
  before = fake.stats.runQuery;
  const updatedQuery = await manager.listRows('app', 'items', { where: { group: 'a' } });
  assert.equal(updatedQuery.rows.length, 0);
  assert.equal(fake.stats.runQuery, before + 1);

  await manager.deleteRows('app', 'items', { where: { group: 'b' } });
  before = fake.stats.runQuery;
  const deletedQuery = await manager.listRows('app', 'items', { orderBy: 'id' });
  assert.equal(deletedQuery.rows.length, 0);
  assert.equal(fake.stats.runQuery, before + 1);
  await assert.rejects(() => manager.getRow('app', 'items', row1), (err) => err.statusCode === 404);
});

test('DatabaseManager invalidates cache on table/database lifecycle and key rotation; handles failures and LRU eviction', async () => {
  const fake = createFakeFirestore();
  let clock = 1_700_000_000_000;
  const telemetry = new DbTelemetry({ ttlMs: 60000, maxEntries: 50, now: () => clock });
  const make = () => new DatabaseManager({
    config: { dbCacheTtlMs: 60000, dbCacheMaxEntries: 50 },
    firestore: fake,
    logger: quietLogger,
    telemetry,
    now: () => clock,
  });
  let manager = make();
  const { database } = await manager.createDatabase({ name: 'App', slug: 'app' });
  await manager.createTable('app', { name: 'items', columns: [{ name: 'name' }] });
  const { ids: [rowId] } = await manager.insertRows('app', 'items', { name: 'one' });

  // createDatabase invalidates databases cache.
  await manager.listDatabases();
  await manager.listDatabases();
  const list0 = fake.stats.listDocuments;
  await manager.createDatabase({ name: 'Second', slug: 'second' });
  const afterCreate = await manager.listDatabases();
  assert.deepEqual(afterCreate.databases.map((d) => d.slug), ['app', 'second']);
  assert.equal(fake.stats.listDocuments, list0 + 1);

  // listTables caching + createTable/dropTable invalidations.
  const list1 = fake.stats.listDocuments;
  await manager.listTables('app');
  await manager.listTables('app');
  assert.equal(fake.stats.listDocuments, list1 + 1);
  await manager.createTable('app', { name: 'temp' });
  const tablesAfterCreate = await manager.listTables('app');
  assert.equal(fake.stats.listDocuments, list1 + 2);
  assert.deepEqual(tablesAfterCreate.tables.map((t) => t.name), ['items', 'temp']);
  await manager.dropTable('app', 'temp');
  const tablesAfterDrop = await manager.listTables('app');
  assert.equal(fake.stats.listDocuments, list1 + 4);
  assert.deepEqual(tablesAfterDrop.tables.map((t) => t.name), ['items']);

  // Dropping a table invalidates cached tablemeta and rows.
  await manager.getRow('app', 'items', rowId);
  assert.equal(manager._cache.has('tablemeta:app:items'), true);
  await manager.dropTable('app', 'items');
  assert.equal(manager._cache.has('tablemeta:app:items'), false);
  await assert.rejects(() => manager.listRows('app', 'items'), (err) => err.statusCode === 404);
  // Recreating works and does not serve stale rows.
  await manager.createTable('app', { name: 'items', columns: [{ name: 'name' }] });
  assert.equal((await manager.listRows('app', 'items')).rows.length, 0);

  // rotateApiKey invalidates cached dbmeta while keeping live verification.
  await manager.listTables('app');
  assert.equal(manager._cache.has('dbmeta:app'), true);
  const rotated = await manager.rotateApiKey('app');
  assert.equal(manager._cache.has('dbmeta:app'), false);
  assert.equal(await manager.authenticateApiKey(database.apiKey), null);
  assert.deepEqual(await manager.authenticateApiKey(rotated.apiKey), { slug: 'app' });

  // Failed reads are not cached.
  await manager.insertRows('app', 'items', { name: 'two' });
  const originalRunQuery = fake.runQuery;
  let attempts = 0;
  let failOnce = true;
  fake.runQuery = async (...args) => {
    attempts += 1;
    if (failOnce) {
      failOnce = false;
      throw new FirestoreHttpError(503, 'Service unavailable', 'UNAVAILABLE');
    }
    return originalRunQuery(...args);
  };
  await assert.rejects(
    () => manager.listRows('app', 'items', { where: { name: 'two' } }),
    (err) => err.statusCode === 502,
  );
  assert.equal(attempts, 1);
  const recovered = await manager.listRows('app', 'items', { where: { name: 'two' } });
  assert.equal(recovered.rows.length, 1);
  assert.equal(attempts, 2);
  fake.runQuery = originalRunQuery;

  // deleteDatabase invalidates databases + all per-slug entries.
  await manager.listDatabases();
  await manager.listTables('app');
  await manager.getRow('app', 'items', rowId).catch(() => {});
  await manager.deleteDatabase('app');
  assert.equal(manager._cache.has(`dbmeta:app`), false);
  assert.equal(manager._cache.has('tables:app'), false);
  const remainingKeys = [...manager._cache.keys()].filter((key) => key.includes(':app:') || key.endsWith(':app'));
  assert.deepEqual(remainingKeys, []);
  assert.deepEqual((await manager.listDatabases()).databases.map((d) => d.slug), ['second']);
  await assert.rejects(() => manager.listTables('app'), (err) => err.statusCode === 404);

  // LRU eviction with maxEntries=2.
  const evictTelemetry = new DbTelemetry({ ttlMs: 60000, maxEntries: 2, now: () => clock });
  const evictManager = new DatabaseManager({
    config: { dbCacheTtlMs: 60000, dbCacheMaxEntries: 2 },
    firestore: fake,
    logger: quietLogger,
    telemetry: evictTelemetry,
    now: () => clock,
  });
  await evictManager.createDatabase({ name: 'Evict', slug: 'evict' });
  await evictManager.createTable('evict', { name: 'items', columns: [{ name: 'name' }] });
  const { ids: [e1, e2] } = await evictManager.insertRows('evict', 'items', [{ name: 'a' }, { name: 'b' }]);
  const getsBefore = fake.stats.getDocument;
  await evictManager.getRow('evict', 'items', e1);
  await evictManager.getRow('evict', 'items', e2);
  const getsAfterTwo = fake.stats.getDocument;
  assert.equal(getsAfterTwo, getsBefore + 2);
  await evictManager.getRow('evict', 'items', e1);
  assert.equal(fake.stats.getDocument, getsAfterTwo + 1, 'oldest row entry should have been evicted');
  const evictSnap = evictManager.getTelemetry();
  assert.equal(evictSnap.cache.entries, 2);
  assert.equal(evictSnap.cache.maxEntries, 2);

  // Disabled cache (TTL=0) never serves hits.
  const disabledTelemetry = new DbTelemetry({ ttlMs: 0, maxEntries: 10, now: () => clock });
  const disabled = new DatabaseManager({
    config: { dbCacheTtlMs: 0, dbCacheMaxEntries: 10 },
    firestore: fake,
    logger: quietLogger,
    telemetry: disabledTelemetry,
    now: () => clock,
  });
  const dRun = fake.stats.runQuery;
  await disabled.listRows('evict', 'items');
  await disabled.listRows('evict', 'items');
  assert.equal(fake.stats.runQuery, dRun + 2);
  const disabledSnap = disabled.getTelemetry();
  assert.equal(disabledSnap.cache.hits, 0);
  assert.equal(disabledSnap.cache.entries, 0);
  assert.equal(disabledSnap.cache.ttlMs, 0);
});


test('parseApiKey uses dot delimiter and handles underscores/hyphens in slug and suffix', () => {
  assert.deepEqual(parseApiKey('zdb_my-app_1.AbC_def-1234567890'), { slug: 'my-app_1' });
  assert.deepEqual(parseApiKey('zdb_my-app_1.________________'), { slug: 'my-app_1' });
  assert.deepEqual(parseApiKey('zdb_a.b-c_d-e-f_1234567'), { slug: 'a' });
  assert.deepEqual(parseApiKey('zdb_my-slug.AbCdEfGhIjKlMnOpQrStUv'), { slug: 'my-slug' });
  // Old ambiguous underscore format and malformed keys must be rejected.
  for (const bad of [
    'zdb_my-app_1234567890abcdef',
    'zdb_my-app_1.abcdefghijklmnop.extra',
    'zdb_app.',
    'zdb_app.short',
    'zdb_app.123456789012345',
    'zdb_.abcdefghijklmnop',
    'zdb_Bad.abcdefghijklmnop',
    'zdb_app.abc.defghijklmnop',
    'zdb_app.abc defghijklmnop',
    'zdb_app.abcdefghijklmnop!',
    `zdb_app.${'a'.repeat(129)}`,
    '',
    null,
    undefined,
    123,
    'x',
  ]) {
    assert.equal(parseApiKey(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('rotateApiKey reads fresh metadata instead of merging stale cached dbmeta', async () => {
  const fake = createFakeFirestore();
  const manager = new DatabaseManager({
    config: { dbCacheTtlMs: 60000, dbCacheMaxEntries: 50 },
    firestore: fake,
    logger: quietLogger,
  });
  const { database } = await manager.createDatabase({ name: 'Original Name', slug: 'app' });
  // Prime the dbmeta cache via listTables.
  await manager.listTables('app');
  assert.equal(manager._cache.has('dbmeta:app'), true);
  // Change the metadata directly in Firestore (simulating another writer/update).
  const metaKey = 'mem://documents/zlambda_databases/app';
  const current = fake.docs.get(metaKey);
  fake.docs.set(metaKey, {
    ...current,
    name: 'Renamed Externally',
    note: 'fresh-field',
    updatedAt: '2026-02-02T00:00:00.000Z',
  });
  const rotated = await manager.rotateApiKey('app');
  const after = fake.docs.get(metaKey);
  assert.equal(after.name, 'Renamed Externally');
  assert.equal(after.note, 'fresh-field');
  assert.equal(after.apiKeyHash.length, 64);
  assert.equal(after.apiKeyHash.includes(rotated.apiKey), false);
  assert.equal(manager._cache.has('dbmeta:app'), false);
  assert.equal(await manager.authenticateApiKey(database.apiKey), null);
  assert.deepEqual(await manager.authenticateApiKey(rotated.apiKey), { slug: 'app' });
});
