import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { FileStateStore } from '../src/state/file-store.js';

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlambda-state-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('FileStateStore.load returns [] when the state file does not exist', async () => {
  await withTempDir(async (dir) => {
    const store = new FileStateStore({ filePath: path.join(dir, 'nested', 'state.json') });
    assert.deepEqual(await store.load(), []);
  });
});

test('FileStateStore saves and loads routes with version 1 envelope', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'state', 'state.json');
    const store = new FileStateStore({ filePath });
    const routes = [
      { route: '/app1', repo: 'owner/one', tag: 'latest', asset: 'source', startCmd: 'node server.js', env: { FOO: 'bar' }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      { route: '/app2', repo: 'owner/two', tag: 'v1.0.0', asset: 'linux-amd64', startCmd: './run', env: {} },
    ];
    await store.save(routes);
    assert.deepEqual(await store.load(), routes);
    const onDisk = JSON.parse(await readFile(filePath, 'utf8'));
    assert.equal(onDisk.version, 1);
    assert.ok(!Number.isNaN(Date.parse(onDisk.updatedAt)));
    assert.deepEqual(onDisk.routes, routes);
    assert.ok((await readFile(filePath, 'utf8')).endsWith('\n'));
  });
});

test('FileStateStore overwrites atomically and leaves no temp files', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'state.json');
    const store = new FileStateStore({ filePath });
    await store.save([{ route: '/first' }]);
    await store.save([{ route: '/second' }, { route: '/third' }]);
    assert.deepEqual(await store.load(), [{ route: '/second' }, { route: '/third' }]);
    const entries = await readdir(dir);
    assert.deepEqual(entries, ['state.json']);
  });
});

test('FileStateStore rejects invalid JSON', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'state.json');
    await writeFile(filePath, '{not json', 'utf8');
    const store = new FileStateStore({ filePath });
    await assert.rejects(() => store.load(), /not valid JSON/i);
  });
});

test('FileStateStore rejects invalid state shapes', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'state.json');
    const store = new FileStateStore({ filePath });
    for (const content of [
      '',
      'null',
      '[]',
      '{}',
      JSON.stringify({ version: 2, routes: [] }),
      JSON.stringify({ version: 1, routes: {} }),
      JSON.stringify({ version: 1 }),
    ]) {
      await writeFile(filePath, content, 'utf8');
      await assert.rejects(() => store.load(), /Invalid state/i, `content=${content}`);
    }
  });
});

test('FileStateStore rejects saving non-array routes', async () => {
  await withTempDir(async (dir) => {
    const store = new FileStateStore({ filePath: path.join(dir, 'state.json') });
    await assert.rejects(() => store.save({ routes: [] }));
  });
});
