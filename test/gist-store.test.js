import test from 'node:test';
import assert from 'node:assert/strict';
import { GistStateStore } from '../src/state/gist-store.js';

const quietLogger = { log() {}, error() {}, warn() {} };

function makeGistServer(initial = []) {
  const apiBase = 'https://api.github.test';
  const gists = new Map();
  for (const g of initial) gists.set(g.id, structuredClone(g));
  const calls = [];
  let nextId = 1;
  let forceTruncated = null;

  const response = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });

  const fetchImpl = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const headers = options.headers || {};
    calls.push({ method, url, headers, body: options.body ? JSON.parse(options.body) : undefined });
    const parsed = new URL(url);

    if (parsed.origin !== apiBase) return response(404, { message: 'not found' });

    if (method === 'GET' && parsed.pathname === '/gists') {
      const list = [...gists.values()].map((g) => ({
        id: g.id,
        description: g.description,
        files: Object.fromEntries(Object.keys(g.files).map((name) => [name, { filename: name }])),
      }));
      return response(200, list);
    }

    if (method === 'POST' && parsed.pathname === '/gists') {
      const body = JSON.parse(options.body);
      const id = `gist-${nextId++}`;
      const files = {};
      for (const [name, file] of Object.entries(body.files || {})) {
        files[name] = { content: file.content };
      }
      const gist = { id, description: body.description, public: body.public, files };
      gists.set(id, gist);
      return response(201, { id, description: gist.description, files: gist.files });
    }

    const rawMatch = /^\/raw\/(.+)$/.exec(parsed.pathname);
    if (method === 'GET' && rawMatch) {
      const gist = gists.get(decodeURIComponent(rawMatch[1]));
      const file = gist && gist.files['zlambda-state.json'];
      if (!file) return response(404, { message: 'not found' });
      return response(200, file.content);
    }

    const gistMatch = /^\/gists\/([^/]+)$/.exec(parsed.pathname);
    if (gistMatch) {
      const id = decodeURIComponent(gistMatch[1]);
      const gist = gists.get(id);
      if (!gist) return response(404, { message: 'not found' });
      if (method === 'GET') {
        const files = {};
        for (const [name, file] of Object.entries(gist.files)) {
          if (forceTruncated === id) {
            files[name] = {
              filename: name,
              truncated: true,
              content: file.content.slice(0, 10),
              raw_url: `${apiBase}/raw/${encodeURIComponent(id)}`,
            };
          } else {
            files[name] = { filename: name, content: file.content, truncated: false };
          }
        }
        return response(200, { id, description: gist.description, files });
      }
      if (method === 'PATCH') {
        const body = JSON.parse(options.body);
        for (const [name, file] of Object.entries(body.files || {})) {
          gist.files[name] = { content: file.content };
        }
        return response(200, { id, files: gist.files });
      }
    }

    return response(404, { message: 'not found' });
  };

  return {
    apiBase,
    gists,
    calls,
    fetchImpl,
    setTruncated: (id) => {
      forceTruncated = id;
    },
  };
}

const sampleRoutes = [
  {
    route: '/app1',
    repo: 'owner/one',
    tag: 'latest',
    asset: 'source',
    startCmd: 'node server.mjs',
    env: { APP_VERSION: 'v1' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

test('GistStateStore auto-creates a private gist and round-trips saved state', async () => {
  const server = makeGistServer();
  const store = new GistStateStore({
    token: 'ghp_test_token',
    filename: 'zlambda-state.json',
    apiBase: server.apiBase,
    fetchImpl: server.fetchImpl,
    logger: quietLogger,
  });

  assert.deepEqual(await store.load(), []);
  assert.equal(server.gists.size, 1);
  const created = [...server.gists.values()][0];
  assert.equal(created.description, 'zlambda-state');
  assert.equal(created.public, false);
  assert.equal(store.gistId, created.id);
  const createCall = server.calls.find((c) => c.method === 'POST' && c.url.endsWith('/gists'));
  assert.equal(createCall.headers.Authorization, 'Bearer ghp_test_token');
  assert.equal(createCall.headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(createCall.body.public, false);
  assert.deepEqual(JSON.parse(createCall.body.files['zlambda-state.json'].content), {
    version: 1,
    updatedAt: JSON.parse(createCall.body.files['zlambda-state.json'].content).updatedAt,
    routes: [],
  });

  await store.save(sampleRoutes);
  const patchCall = server.calls.find((c) => c.method === 'PATCH');
  assert.ok(patchCall.url.endsWith(`/gists/${created.id}`));
  assert.equal(server.gists.size, 1);

  const loaded = await store.load();
  assert.deepEqual(loaded, sampleRoutes);
});

test('GistStateStore discovers an existing state gist when GIST_ID is unset', async () => {
  const existingContent = JSON.stringify({ version: 1, routes: sampleRoutes });
  const server = makeGistServer([
    { id: 'other', description: 'unrelated', public: false, files: { 'zlambda-state.json': { content: '{}' } } },
    { id: 'found', description: 'zlambda-state', public: false, files: { 'zlambda-state.json': { content: existingContent } } },
  ]);
  const store = new GistStateStore({
    token: 'ghp_test_token',
    apiBase: server.apiBase,
    fetchImpl: server.fetchImpl,
    logger: quietLogger,
  });
  const loaded = await store.load();
  assert.deepEqual(loaded, sampleRoutes);
  assert.equal(store.gistId, 'found');
  assert.equal(server.gists.size, 2);
  assert.equal(server.calls.some((c) => c.method === 'POST' && c.url.endsWith('/gists')), false);

  // Explicit GIST_ID skips discovery entirely.
  const before = server.calls.length;
  const explicit = new GistStateStore({
    token: 'ghp_test_token',
    gistId: 'found',
    apiBase: server.apiBase,
    fetchImpl: server.fetchImpl,
    logger: quietLogger,
  });
  assert.deepEqual(await explicit.load(), sampleRoutes);
  assert.equal(server.calls.slice(before).some((c) => c.url.includes('/gists?')), false);
});

test('GistStateStore fetches raw_url when the API content is truncated', async () => {
  const server = makeGistServer([
    {
      id: 'trunc',
      description: 'zlambda-state',
      public: false,
      files: { 'zlambda-state.json': { content: JSON.stringify({ version: 1, routes: sampleRoutes }) } },
    },
  ]);
  server.setTruncated('trunc');
  const store = new GistStateStore({
    token: 'ghp_test_token',
    gistId: 'trunc',
    apiBase: server.apiBase,
    fetchImpl: server.fetchImpl,
    logger: quietLogger,
  });
  const loaded = await store.load();
  assert.deepEqual(loaded, sampleRoutes);
  const rawCall = server.calls.find((c) => c.url.includes('/raw/trunc'));
  assert.ok(rawCall);
  assert.equal(rawCall.headers.Authorization, 'Bearer ghp_test_token');
});

test('GistStateStore rejects malformed state content', async () => {
  const server = makeGistServer([
    {
      id: 'broken',
      description: 'zlambda-state',
      public: false,
      files: { 'zlambda-state.json': { content: JSON.stringify({ version: 1, routes: 'nope' }) } },
    },
  ]);
  const store = new GistStateStore({
    token: 'ghp_test_token',
    gistId: 'broken',
    apiBase: server.apiBase,
    fetchImpl: server.fetchImpl,
    logger: quietLogger,
  });
  await assert.rejects(() => store.load(), /Invalid state in gist/);
});
