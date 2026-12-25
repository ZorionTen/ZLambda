import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { access, mkdtemp, mkdir, readdir, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import {
  AppError,
  ValidationError,
  NotFoundError,
  ConflictError,
} from '../src/errors.js';
import { buildServiceEnv, SupervisedProcess } from '../src/process-supervisor.js';
import { PortAllocator, ServiceManager } from '../src/service-manager.js';
import {
  buildInitialConfig,
  writeInitialConfig,
  serviceRouteId,
  buildServiceRoute,
  CaddyClient,
} from '../src/caddy.js';
import { buildEgetArgs } from '../src/downloader.js';
import { FileStateStore } from '../src/state/file-store.js';
import { waitForHealth } from '../src/health.js';
import { MetricsCollector } from '../src/metrics.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('error classes carry status codes and codes', () => {
  const app = new AppError('boom');
  assert.ok(app instanceof Error);
  assert.equal(app.name, 'AppError');
  assert.equal(app.statusCode, 500);
  assert.equal(app.expose, true);
  assert.equal(app.code, undefined);
  const hidden = new AppError('secret', { statusCode: 503, code: 'x', expose: false });
  assert.equal(hidden.statusCode, 503);
  assert.equal(hidden.code, 'x');
  assert.equal(hidden.expose, false);

  const val = new ValidationError('bad');
  assert.ok(val instanceof AppError);
  assert.equal(val.statusCode, 400);
  assert.equal(val.code, 'validation_error');
  assert.equal(val.expose, true);

  const nf = new NotFoundError('missing');
  assert.ok(nf instanceof AppError);
  assert.equal(nf.statusCode, 404);
  assert.equal(nf.code, 'not_found');

  const conflict = new ConflictError('taken');
  assert.ok(conflict instanceof AppError);
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.code, 'conflict');
});

test('buildServiceEnv keeps only allowlisted host vars and hides secrets', () => {
  const baseEnv = {
    PATH: '/usr/bin',
    HOME: '/home/someone',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TZ: 'UTC',
    TMPDIR: '/tmp/x',
    SSL_CERT_FILE: '/etc/ssl/cert.pem',
    LD_LIBRARY_PATH: '/opt/lib',
    FIREBASE_SERVICE_ACCOUNT_JSON: '{"project_id":"decoy","client_email":"decoy@example.com","private_key":"decoy"}',
    FIREBASE_PROJECT_ID: 'decoy-project',
    BOOTSTRAP_PASSWORD: 'super-secret-bootstrap',
    OAUTH_SECRET: 'super-secret-oauth',
    GITHUB_TOKEN: 'ghp_secret',
    RANDOM_PARENT_VAR: 'should-not-leak',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
  };
  const env = buildServiceEnv({ FOO: 'bar', NODE_ENV: 'production' }, 3005, baseEnv);
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    HOME: '/home/someone',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TZ: 'UTC',
    TMPDIR: '/tmp/x',
    SSL_CERT_FILE: '/etc/ssl/cert.pem',
    LD_LIBRARY_PATH: '/opt/lib',
    FOO: 'bar',
    NODE_ENV: 'production',
    PORT: '3005',
    HOST: '127.0.0.1',
    HOSTNAME: '127.0.0.1',
    BIND_HOST: '127.0.0.1',
  });
  assert.equal('FIREBASE_SERVICE_ACCOUNT_JSON' in env, false);
  assert.equal('FIREBASE_PROJECT_ID' in env, false);
  assert.equal('BOOTSTRAP_PASSWORD' in env, false);
  assert.equal('OAUTH_SECRET' in env, false);
  assert.equal('GITHUB_TOKEN' in env, false);
  assert.equal('RANDOM_PARENT_VAR' in env, false);
  assert.equal('AWS_SECRET_ACCESS_KEY' in env, false);
});

test('buildServiceEnv defaults HOME and forces bind vars over extra env', () => {
  const env = buildServiceEnv({ HOST: '0.0.0.0', HOSTNAME: 'evil', BIND_HOST: '0.0.0.0', PORT: '9999' }, 3100, { PATH: '/bin' });
  assert.equal(env.HOME, '/tmp');
  assert.equal(env.PORT, '3100');
  assert.equal(env.HOST, '127.0.0.1');
  assert.equal(env.HOSTNAME, '127.0.0.1');
  assert.equal(env.BIND_HOST, '127.0.0.1');
});

test('PortAllocator hands out lowest free ports and reuses released ones', () => {
  const ports = new PortAllocator(3001, 3003);
  assert.equal(ports.allocate(), 3001);
  assert.equal(ports.allocate(), 3002);
  assert.equal(ports.allocate(), 3003);
  assert.throws(() => ports.allocate(), /No free service ports/);
  ports.release(3002);
  assert.equal(ports.allocate(), 3002);
  ports.release(9999);
  assert.throws(() => ports.allocate(), /No free service ports/);
  ports.release(3001);
  ports.release(3002);
  ports.release(3003);
  assert.equal(ports.allocate(), 3001);
});

test('serviceRouteId and buildServiceRoute produce the Caddy route contract', () => {
  assert.equal(serviceRouteId('/app1'), 'zlambda-svc-app1');
  const route = buildServiceRoute('/app1', 3001);
  assert.deepEqual(route, {
    '@id': 'zlambda-svc-app1',
    match: [{ path: ['/app1', '/app1/*'] }],
    handle: [
      { handler: 'rewrite', strip_path_prefix: '/app1' },
      {
        handler: 'reverse_proxy',
        upstreams: [{ dial: '127.0.0.1:3001' }],
        headers: { request: { set: { 'X-Forwarded-Prefix': ['/app1'] } } },
      },
    ],
    terminal: true,
  });
  assert.equal(buildServiceRoute('/app1', 3001, 'localhost').handle[1].upstreams[0].dial, 'localhost:3001');
});

test('buildInitialConfig matches the verified Caddy 2.11 config and writeInitialConfig writes it', async () => {
  const config = buildInitialConfig({ caddyAdminPort: 2019, port: 10000 });
  assert.deepEqual(config, {
    admin: { listen: '127.0.0.1:2019', config: { persist: false } },
    logging: { logs: { default: { level: 'WARN' } } },
    apps: {
      http: {
        servers: {
          zlambda: {
            listen: [':10000'],
            automatic_https: { disable: true },
            routes: [],
          },
        },
      },
    },
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlambda-caddy-test-'));
  try {
    const filePath = await writeInitialConfig({ caddyAdminPort: 2099, port: 8123, stateDir: dir });
    assert.equal(filePath, path.join(dir, 'caddy.json'));
    const onDisk = JSON.parse(await readFile(filePath, 'utf8'));
    assert.deepEqual(onDisk, buildInitialConfig({ caddyAdminPort: 2099, port: 8123 }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function startFakeCaddyAdmin(initialRoutes) {
  const routesPath = '/config/apps/http/servers/zlambda/routes';
  const calls = [];
  let stored = structuredClone(initialRoutes);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
      if (req.url === routesPath && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(stored));
        return;
      }
      if (req.url === routesPath && req.method === 'PATCH') {
        stored = body ? JSON.parse(body) : [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ routes: stored }));
        return;
      }
      if (req.url === '/config/') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end('{"error":"unexpected request"}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    calls,
    get stored() { return stored; },
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('CaddyClient.ensureControlRoutes installs control routes with one atomic PATCH and preserves others', async () => {
  const staleControl = { '@id': 'zlambda-admin-auth', handle: [{ handler: 'static_response', status_code: 500 }] };
  const existingService = buildServiceRoute('/app1', 3001);
  const admin = await startFakeCaddyAdmin([staleControl, existingService, { '@id': 'zlambda-public' }]);

  try {
    const client = new CaddyClient({ baseUrl: admin.baseUrl, controlPort: 9000 });
    await client.waitReady(2000, 20);
    await client.ensureControlRoutes();

    const patches = admin.calls.filter((c) => c.method === 'PATCH' && c.url === '/config/apps/http/servers/zlambda/routes');
    assert.equal(patches.length, 1, 'expected exactly one atomic PATCH');
    assert.equal(admin.calls.filter((c) => c.method === 'DELETE' || c.method === 'POST').length, 0);
    const installed = patches[0].body;
    assert.ok(Array.isArray(installed));
    assert.deepEqual(installed.map((r) => r['@id']), [
      'zlambda-admin',
      'zlambda-public',
      'zlambda-svc-app1',
    ]);
    const [adminProxy, pub, service] = installed;
    assert.equal(installed.some((r) => r['@id'] === 'zlambda-admin-auth'), false);
    assert.equal(JSON.stringify(installed).includes('Bearer'), false);
    assert.deepEqual(adminProxy.match, [{ path: ['/_admin', '/_admin/*'] }]);
    assert.equal(adminProxy.handle[0].upstreams[0].dial, '127.0.0.1:9000');
    assert.deepEqual(pub.match, [{ path: ['/', '/ui', '/ui/*', '/auth/*', '/db/*', '/mcp', '/oauth/*', '/.well-known/*'] }]);
    assert.equal(pub.handle[0].upstreams[0].dial, '127.0.0.1:9000');
    assert.deepEqual(service, existingService);
    assert.deepEqual(admin.stored, installed);

    // Idempotent on retry: still one PATCH per call, same resulting route set.
    await client.ensureControlRoutes();
    assert.equal(admin.calls.filter((c) => c.method === 'PATCH').length, 2);
    assert.deepEqual(admin.stored.map((r) => r['@id']), [
      'zlambda-admin',
      'zlambda-public',
      'zlambda-svc-app1',
    ]);
    assert.deepEqual(await client.getRoutes(), admin.stored);
  } finally {
    await admin.close();
  }
});

test('CaddyClient.upsertServiceRoute replaces or appends a route atomically via PATCH', async () => {
  const initial = [
    { '@id': 'zlambda-admin' },
    { '@id': 'zlambda-public' },
    buildServiceRoute('/app1', 3001),
    buildServiceRoute('/app2', 3002),
  ];
  const admin = await startFakeCaddyAdmin(initial);
  try {
    const client = new CaddyClient({ baseUrl: admin.baseUrl, controlPort: 9000 });

    await client.upsertServiceRoute(buildServiceRoute('/app1', 3999));
    let patches = admin.calls.filter((c) => c.method === 'PATCH');
    assert.equal(patches.length, 1);
    assert.deepEqual(admin.stored.map((r) => r['@id']), [
      'zlambda-admin',
      'zlambda-public',
      'zlambda-svc-app2',
      'zlambda-svc-app1',
    ]);
    const replaced = admin.stored.find((r) => r['@id'] === 'zlambda-svc-app1');
    assert.equal(replaced.handle[1].upstreams[0].dial, '127.0.0.1:3999');
    assert.ok(admin.stored.some((r) => r['@id'] === 'zlambda-svc-app2' && r.handle[1].upstreams[0].dial === '127.0.0.1:3002'));

    await client.upsertServiceRoute(buildServiceRoute('/app3', 3003));
    patches = admin.calls.filter((c) => c.method === 'PATCH');
    assert.equal(patches.length, 2);
    assert.deepEqual(admin.stored.map((r) => r['@id']), [
      'zlambda-admin',
      'zlambda-public',
      'zlambda-svc-app2',
      'zlambda-svc-app1',
      'zlambda-svc-app3',
    ]);
    assert.equal(admin.calls.filter((c) => c.method === 'POST' || c.method === 'DELETE').length, 0);
  } finally {
    await admin.close();
  }
});

test('buildEgetArgs builds source, asset and tag arguments', () => {
  assert.deepEqual(
    buildEgetArgs({ repo: 'owner/repo', tag: 'latest', asset: 'source', destDir: '/dest' }),
    ['owner/repo', '--to', '/dest', '--file=*', '--all', '--quiet', '--source'],
  );
  assert.deepEqual(
    buildEgetArgs({ repo: 'owner/repo', tag: 'v1.2.3', asset: 'linux-amd64', destDir: '/dest' }),
    ['owner/repo', '--to', '/dest', '--file=*', '--all', '--quiet', '--asset=linux-amd64', '--tag=v1.2.3'],
  );
  assert.deepEqual(
    buildEgetArgs({ repo: 'owner/repo', tag: undefined, asset: 'linux-amd64', destDir: '/dest' }),
    ['owner/repo', '--to', '/dest', '--file=*', '--all', '--quiet', '--asset=linux-amd64'],
  );
  assert.deepEqual(
    buildEgetArgs({ repo: 'owner/repo', tag: 'latest', asset: 'source', destDir: '/dest' }),
    ['owner/repo', '--to', '/dest', '--file=*', '--all', '--quiet', '--source'],
  );
});

test('waitForHealth resolves when an HTTP server responds and retries 5xx', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    if (hits < 3) {
      res.writeHead(503);
      res.end('starting');
    } else {
      res.writeHead(404);
      res.end('nope');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const result = await waitForHealth({ port, timeoutMs: 3000, intervalMs: 20 });
    assert.equal(result.statusCode, 404);
    assert.ok(hits >= 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('waitForHealth fails fast when process is dead or times out', async () => {
  await assert.rejects(
    () => waitForHealth({ port: 1, timeoutMs: 1000, intervalMs: 10, isDead: () => true, getLogs: () => ['boom'] }),
    (err) => err instanceof AppError && err.statusCode === 502 && /boom/.test(err.message),
  );
  await assert.rejects(
    () => waitForHealth({ port: 1, timeoutMs: 150, intervalMs: 20 }),
    (err) => err instanceof AppError && err.statusCode === 504 && /timed out/i.test(err.message),
  );
});

test('MetricsCollector returns null for missing pid and does not sample unrelated groups', () => {
  const collector = new MetricsCollector({ clockTicks: 100 });
  assert.equal(collector.sampleService('/app', null), null);
  assert.equal(collector.sampleService('/app', 0), null);
  const sample = collector.sampleService('/app', 2147483646);
  assert.equal(sample, null);
});

test('SupervisedProcess stops a shell and its child process group', async () => {
  const logger = { log() {}, error() {}, warn() {} };
  const proc = new SupervisedProcess({
    name: 'sleeper',
    command: 'node -e "setInterval(() => {}, 1000)"',
    cwd: os.tmpdir(),
    port: 39222,
    logger,
    stopGraceMs: 1000,
    baseEnv: process.env,
  });
  proc.start();
  await sleep(100);
  const pid = proc.currentPid;
  assert.ok(pid > 0);
  assert.equal(proc.hasExited(), false);
  assert.equal(proc.status, 'running');
  await proc.stop({ graceMs: 1000 });
  assert.equal(proc.status, 'stopped');
  assert.equal(proc.hasExited(), true);
  assert.equal(proc.currentPid, null);
});

test('SupervisedProcess auto-restarts after exit when enabled and resets on stop', async () => {
  const logger = { log() {}, error() {}, warn() {} };
  const proc = new SupervisedProcess({
    name: 'crasher',
    command: 'node -e "process.exit(1)"',
    cwd: os.tmpdir(),
    port: 39223,
    logger,
    autoRestart: true,
    baseDelayMs: 20,
    maxDelayMs: 50,
    stopGraceMs: 500,
    baseEnv: process.env,
  });
  proc.start();
  await sleep(250);
  assert.ok(proc.restartCount >= 1);
  await proc.stop();
  assert.equal(proc.status, 'stopped');
  const count = proc.restartCount;
  await sleep(120);
  assert.equal(proc.restartCount, count);
  assert.equal(proc.status, 'stopped');
});

// --- ServiceManager unit tests with fakes + real local processes -----------

function makeFakeCaddy() {
  const routes = new Map();
  const calls = [];
  return {
    routes,
    calls,
    failNextAdd: false,
    failNextRemove: false,
    async removeRoute(id) {
      calls.push(['remove', id]);
      if (this.failNextRemove) {
        this.failNextRemove = false;
        throw new Error('remove failed');
      }
      routes.delete(id);
    },
    async addServiceRoute(routeConfig) {
      calls.push(['add', routeConfig['@id']]);
      if (this.failNextAdd) {
        this.failNextAdd = false;
        throw new Error('add failed');
      }
      routes.set(routeConfig['@id'], routeConfig);
    },
  };
}

function makeUpsertCaddy() {
  const routes = new Map();
  const calls = [];
  return {
    routes,
    calls,
    failNextUpsert: false,
    async upsertServiceRoute(routeConfig) {
      const dial = routeConfig.handle[1].upstreams[0].dial;
      calls.push(['upsert', routeConfig['@id'], dial]);
      if (this.failNextUpsert) {
        this.failNextUpsert = false;
        throw new Error('patch failed');
      }
      routes.set(routeConfig['@id'], routeConfig);
    },
    async removeRoute(id) {
      calls.push(['remove', id]);
      routes.delete(id);
    },
    async addServiceRoute() {
      throw new Error('addServiceRoute should not be used when upsertServiceRoute exists');
    },
  };
}

function makeConfig(dir, overrides = {}) {
  return {
    stateDir: path.join(dir, 'state'),
    servicesDir: path.join(dir, 'services'),
    stateFile: path.join(dir, 'state', 'state.json'),
    portStart: 3401,
    portEnd: 3420,
    maxServices: 2,
    healthTimeoutMs: 8000,
    healthIntervalMs: 30,
    stopGraceMs: 1000,
    restartBaseDelayMs: 30,
    restartMaxDelayMs: 200,
    downloadTimeoutMs: 5000,
    caddyReadyTimeoutMs: 5000,
    firebaseProjectId: 'zlambda-test',
    firebaseServiceAccountJson: '{"project_id":"zlambda-test","client_email":"test@example.com","private_key":"placeholder"}',
    firestoreDatabaseId: '(default)',
    oauthSecret: 'y'.repeat(20),
    bootstrapEmail: '',
    bootstrapPassword: '',
    sessionCookieName: 'zsession',
    sessionTtlMs: 604800000,
    githubToken: '',
    gistId: '',
    gistFilename: 'zlambda-state.json',
    stateBackend: 'file',
    caddyBin: 'caddy',
    egetBin: 'eget',
    publicDir: path.join(dir, 'public'),
    rootDir: dir,
    port: 10000,
    controlPort: 9000,
    caddyAdminPort: 2019,
    controlHost: '127.0.0.1',
    caddyAdminHost: '127.0.0.1',
    caddyAdminUrl: 'http://127.0.0.1:2019',
    publicUrl: 'http://127.0.0.1:10000',
    ...overrides,
  };
}

const quietLogger = { log() {}, error() {}, warn() {} };

function makeDownloader(marker = 'v1') {
  return async ({ destDir }) => {
    await mkdir(destDir, { recursive: true });
    // Simple HTTP server reading PORT, plus an identification marker.
    await writeFile(
      path.join(destDir, 'server.js'),
      `import http from 'node:http';\nconst port = Number(process.env.PORT);\nconst body = ${JSON.stringify(marker)};\nhttp.createServer((req,res)=>{res.writeHead(200);res.end(body);}).listen(port,'127.0.0.1');\n`,
      'utf8',
    );
    await writeFile(path.join(destDir, 'marker.txt'), marker, 'utf8');
  };
}

async function fetchText(port) {
  const res = await fetch(`http://127.0.0.1:${port}/`);
  return res.text();
}

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(20);
  }
  return Boolean(await predicate());
}

test('ServiceManager deploy, redeploy, cap, job queue, metrics and remove (file store)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlambda-manager-test-'));
  const config = makeConfig(dir);
  const caddy = makeFakeCaddy();
  const store = new FileStateStore({ filePath: config.stateFile });
  const marker = { value: 'v1' };
  const downloader = async (args) => {
    await makeDownloader(marker.value)(args);
  };
  const manager = new ServiceManager({
    config,
    caddy,
    store,
    downloader,
    logger: quietLogger,
    metricsCollector: new MetricsCollector({ clockTicks: 100 }),
    baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp' },
  });

  try {
    const def = { route: '/app1', repo: 'owner/one', tag: 'latest', asset: 'source', startCmd: 'node server.js', env: { GREETING: 'hi' } };
    const svc = await manager.deploy(def);
    assert.equal(svc.route, '/app1');
    assert.equal(svc.status, 'running');
    assert.ok(svc.port >= 3401 && svc.port <= 3420);
    assert.ok(svc.pid > 0);
    assert.equal(svc.env.GREETING, 'hi');
    assert.equal(await fetchText(svc.port), 'v1');
    assert.equal(caddy.routes.has('zlambda-svc-app1'), true);
    assert.equal(caddy.routes.get('zlambda-svc-app1').handle[1].upstreams[0].dial, `127.0.0.1:${svc.port}`);
    const saved = await store.load();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].route, '/app1');
    assert.ok(saved[0].createdAt);

    // Stable per-release layout: <servicesDir>/<slug>/releases/<uuid>, never renamed.
    const slugRoot = path.join(config.servicesDir, 'app1');
    const active1 = manager.active.get('/app1');
    assert.equal(active1.rootDir, slugRoot);
    assert.equal(path.dirname(path.dirname(active1.dir)), slugRoot);
    assert.equal(path.basename(path.dirname(active1.dir)), 'releases');
    assert.equal(await pathExists(path.join(active1.dir, 'server.js')), true);
    assert.equal(await pathExists(path.join(config.servicesDir, '.staging')), false);

    // Redeploy same route (replace) keeps active count stable and updates marker/port.
    marker.value = 'v2';
    const svc2 = await manager.deploy({ ...def, env: { GREETING: 'hi2' } });
    assert.equal(svc2.status, 'running');
    assert.notEqual(svc2.pid, svc.pid);
    assert.equal(await fetchText(svc2.port), 'v2');
    await sleep(50);
    await assert.rejects(() => fetchText(svc.port));
    assert.equal(manager.getRoutes().length, 1);
    assert.equal(manager.getRoutes()[0].env.GREETING, 'hi2');
    const active2 = manager.active.get('/app1');
    assert.equal(active2.rootDir, slugRoot);
    assert.notEqual(active2.dir, active1.dir);
    assert.equal(path.dirname(active2.dir), path.dirname(active1.dir));
    assert.equal(await pathExists(active2.dir), true);
    assert.equal(await waitFor(async () => !(await pathExists(active1.dir))), true);
    assert.equal(await pathExists(slugRoot), true);

    // Second service + cap enforcement.
    const job = manager.enqueueDeploy({ route: '/app2', repo: 'owner/two', startCmd: 'node server.js' });
    assert.equal(job.status, 'queued');
    assert.equal(manager.getJob(job.jobId).status, 'queued');
    await manager.runExclusive(async () => {});
    const finished = manager.getJob(job.jobId);
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.service.route, '/app2');
    assert.equal(finished.service.status, 'running');

    await assert.rejects(
      () => manager.deploy({ route: '/app3', repo: 'owner/three', startCmd: 'node server.js' }),
      (err) => err instanceof ConflictError && err.statusCode === 409,
    );
    const failedJob = manager.enqueueDeploy({ route: '/app3', repo: 'owner/three', startCmd: 'node server.js' });
    await manager.runExclusive(async () => {});
    const failed = manager.getJob(failedJob.jobId);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /Service limit reached/);
    assert.equal(failed.statusCode, 409);

    const routes = manager.getRoutes();
    assert.deepEqual(routes.map((r) => r.route), ['/app1', '/app2']);
    assert.ok(routes.every((r) => r.status === 'running'));

    const metrics = manager.getMetrics();
    assert.equal(metrics.totals.services, 2);
    assert.equal(metrics.totals.running, 2);
    assert.equal(metrics.services.length, 2);
    assert.ok(metrics.controlPlane.rssBytes > 0);
    assert.ok(metrics.services[0].memoryBytes > 0);

    // Remove app1 and verify port release, Caddy route removal, persisted state and files.
    const removed = await manager.remove('app1');
    assert.deepEqual(removed, { deleted: true, route: '/app1' });
    assert.equal(caddy.routes.has('zlambda-svc-app1'), false);
    assert.equal(manager.getRoutes().map((r) => r.route).join(','), '/app2');
    assert.equal((await store.load()).length, 1);
    await assert.rejects(() => fetchText(svc2.port));
    await assert.rejects(() => manager.remove('/nope'), NotFoundError);
    assert.equal(await pathExists(slugRoot), false);
    assert.equal(await pathExists(active2.dir), false);

    // Free slot can be reused by a new service.
    const svc3 = await manager.deploy({ route: '/app3', repo: 'owner/three', startCmd: 'node server.js' });
    assert.equal(svc3.status, 'running');
    assert.equal(await fetchText(svc3.port), 'v2');

    await manager.shutdown();
    assert.equal(manager.active.size, 0);
  } finally {
    try { await manager.shutdown(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('ServiceManager rolls back when Caddy add fails during redeploy', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlambda-rollback-test-'));
  const config = makeConfig(dir);
  const caddy = makeFakeCaddy();
  const store = new FileStateStore({ filePath: config.stateFile });
  const marker = { value: 'v1' };
  const downloader = async (args) => makeDownloader(marker.value)(args);
  const manager = new ServiceManager({ config, caddy, store, downloader, logger: quietLogger });
  try {
    const def = { route: '/app1', repo: 'owner/one', startCmd: 'node server.js' };
    const first = await manager.deploy(def);
    assert.equal(await fetchText(first.port), 'v1');
    const oldActive = manager.active.get('/app1');
    const oldDir = oldActive.dir;
    const releasesDir = path.dirname(oldDir);

    marker.value = 'v2';
    caddy.failNextAdd = true;
    await assert.rejects(
      () => manager.deploy(def),
      (err) => err instanceof AppError && err.statusCode === 502 && /Caddy/.test(err.message),
    );

    // Old service is still running and still routed to the old port.
    const active = manager.active.get('/app1');
    assert.equal(active.port, first.port);
    assert.equal(active.proc.currentPid, first.pid);
    assert.equal(active.dir, oldDir);
    assert.equal(await fetchText(first.port), 'v1');
    assert.equal(caddy.routes.get('zlambda-svc-app1').handle[1].upstreams[0].dial, `127.0.0.1:${first.port}`);
    assert.equal((await store.load()).length, 1);
    assert.equal((await readFile(path.join(active.dir, 'marker.txt'), 'utf8')), 'v1');
    // The failed candidate's release dir was removed; the old release dir is untouched.
    assert.deepEqual(await readdir(releasesDir), [path.basename(oldDir)]);

    // A brand-new service that fails during the Caddy switch leaves no slug root behind.
    caddy.failNextAdd = true;
    await assert.rejects(
      () => manager.deploy({ route: '/newfail', repo: 'owner/one', startCmd: 'node server.js' }),
      (err) => err instanceof AppError && err.statusCode === 502 && /Caddy/.test(err.message),
    );
    assert.equal(await pathExists(path.join(config.servicesDir, 'newfail')), false);
    assert.equal(manager.active.has('/newfail'), false);
    assert.deepEqual(manager.getRoutes().map((r) => r.route), ['/app1']);
  } finally {
    try { await manager.shutdown(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('ServiceManager rolls back persisted state when save fails', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlambda-persist-test-'));
  const config = makeConfig(dir);
  const caddy = makeFakeCaddy();
  const realStore = new FileStateStore({ filePath: config.stateFile });
  let failSaves = false;
  const store = {
    load: () => realStore.load(),
    save: async (routes) => {
      if (failSaves) throw new Error('gist unavailable');
      return realStore.save(routes);
    },
  };
  const manager = new ServiceManager({
    config,
    caddy,
    store,
    downloader: makeDownloader('v1'),
    logger: quietLogger,
  });
  try {
    const def = { route: '/app1', repo: 'owner/one', startCmd: 'node server.js' };
    const first = await manager.deploy(def);
    const oldDir = manager.active.get('/app1').dir;
    failSaves = true;
    await assert.rejects(
      () => manager.deploy(def),
      (err) => err instanceof AppError && err.statusCode === 502 && /persist/i.test(err.message),
    );
    failSaves = false;
    assert.equal(manager.active.get('/app1').port, first.port);
    assert.equal(manager.active.get('/app1').dir, oldDir);
    assert.equal(await fetchText(first.port), 'v1');
    assert.equal(caddy.routes.has('zlambda-svc-app1'), true);
    assert.equal((await realStore.load()).length, 1);
    assert.deepEqual(await readdir(path.dirname(oldDir)), [path.basename(oldDir)]);
  } finally {
    try { await manager.shutdown(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('ServiceManager keeps release directory paths stable for apps that cache cwd at startup', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlambda-stable-dir-test-'));
  const config = makeConfig(dir);
  const caddy = makeFakeCaddy();
  const store = new FileStateStore({ filePath: config.stateFile });
  const marker = { value: 'v1' };
  const downloader = async ({ destDir }) => {
    await mkdir(destDir, { recursive: true });
    await writeFile(
      path.join(destDir, 'server.js'),
      `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const port = Number(process.env.PORT);
const startDir = process.cwd(); // cached once at startup, like some Go/Node CLIs
http.createServer((req, res) => {
  try {
    const body = fs.readFileSync(path.join(startDir, 'marker.txt'), 'utf8');
    res.writeHead(200);
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('missing');
  }
}).listen(port, '127.0.0.1');
`,
      'utf8',
    );
    await writeFile(path.join(destDir, 'marker.txt'), marker.value, 'utf8');
  };
  const manager = new ServiceManager({ config, caddy, store, downloader, logger: quietLogger });
  try {
    const def = { route: '/cwdapp', repo: 'owner/cwd', startCmd: 'node server.js' };
    const svc = await manager.deploy(def);
    assert.equal(await fetchText(svc.port), 'v1');
    const firstDir = manager.active.get('/cwdapp').dir;
    assert.equal(path.dirname(path.dirname(firstDir)), path.join(config.servicesDir, 'cwdapp'));

    marker.value = 'v2';
    const svc2 = await manager.deploy(def);
    assert.equal(await fetchText(svc2.port), 'v2');
    const secondDir = manager.active.get('/cwdapp').dir;
    assert.notEqual(secondDir, firstDir);
    assert.equal(path.dirname(secondDir), path.dirname(firstDir));
    assert.equal(await waitFor(async () => !(await pathExists(firstDir))), true);
  } finally {
    try { await manager.shutdown(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('ServiceManager uses atomic Caddy upsert for deploy, rollback and replace when available', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlambda-upsert-test-'));
  const config = makeConfig(dir);
  const caddy = makeUpsertCaddy();
  const realStore = new FileStateStore({ filePath: config.stateFile });
  let failSaves = false;
  const store = {
    load: () => realStore.load(),
    save: async (routes) => {
      if (failSaves) throw new Error('state unavailable');
      return realStore.save(routes);
    },
  };
  const manager = new ServiceManager({
    config,
    caddy,
    store,
    downloader: makeDownloader('v1'),
    logger: quietLogger,
  });
  try {
    const def = { route: '/app1', repo: 'owner/one', startCmd: 'node server.js' };
    const first = await manager.deploy(def);
    assert.deepEqual(caddy.calls, [['upsert', 'zlambda-svc-app1', `127.0.0.1:${first.port}`]]);
    assert.equal(caddy.routes.get('zlambda-svc-app1').handle[1].upstreams[0].dial, `127.0.0.1:${first.port}`);
    const firstDir = manager.active.get('/app1').dir;

    // Replace: one upsert, no separate remove/add.
    caddy.calls.length = 0;
    const second = await manager.deploy(def);
    assert.deepEqual(caddy.calls, [['upsert', 'zlambda-svc-app1', `127.0.0.1:${second.port}`]]);
    assert.equal(caddy.routes.get('zlambda-svc-app1').handle[1].upstreams[0].dial, `127.0.0.1:${second.port}`);
    assert.equal(caddy.routes.size, 1);
    const secondDir = manager.active.get('/app1').dir;
    assert.equal(await waitFor(async () => !(await pathExists(firstDir))), true);

    // Upsert failure during replace: old process route stays unchanged, candidate cleaned up.
    caddy.calls.length = 0;
    caddy.failNextUpsert = true;
    await assert.rejects(
      () => manager.deploy(def),
      (err) => err instanceof AppError && err.statusCode === 502 && /Caddy/.test(err.message),
    );
    assert.equal(caddy.calls.length, 1);
    assert.equal(manager.active.get('/app1').port, second.port);
    assert.equal(manager.active.get('/app1').dir, secondDir);
    assert.equal(caddy.routes.get('zlambda-svc-app1').handle[1].upstreams[0].dial, `127.0.0.1:${second.port}`);
    assert.equal(await fetchText(second.port), 'v1');
    assert.deepEqual(await readdir(path.dirname(secondDir)), [path.basename(secondDir)]);

    // Persist failure after a successful upsert: old route is restored with a second upsert PATCH.
    caddy.calls.length = 0;
    failSaves = true;
    await assert.rejects(
      () => manager.deploy(def),
      (err) => err instanceof AppError && err.statusCode === 502 && /persist/i.test(err.message),
    );
    failSaves = false;
    assert.equal(caddy.calls.length, 2);
    assert.equal(caddy.calls[0][0], 'upsert');
    assert.notEqual(caddy.calls[0][2], `127.0.0.1:${second.port}`);
    assert.deepEqual(caddy.calls[1], ['upsert', 'zlambda-svc-app1', `127.0.0.1:${second.port}`]);
    assert.equal(manager.active.get('/app1').port, second.port);
    assert.equal(manager.active.get('/app1').dir, secondDir);
    assert.equal(caddy.routes.get('zlambda-svc-app1').handle[1].upstreams[0].dial, `127.0.0.1:${second.port}`);
    assert.deepEqual(await readdir(path.dirname(secondDir)), [path.basename(secondDir)]);

    // Delete still uses removeRoute.
    caddy.calls.length = 0;
    await manager.remove('/app1');
    assert.deepEqual(caddy.calls, [['remove', 'zlambda-svc-app1']]);
    assert.equal(caddy.routes.has('zlambda-svc-app1'), false);
    assert.equal(await pathExists(path.join(config.servicesDir, 'app1')), false);
  } finally {
    try { await manager.shutdown(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('ServiceManager rehydrate restores saved services and reports failed ones', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlambda-rehydrate-test-'));
  const config = makeConfig(dir);
  const caddy = makeFakeCaddy();
  const store = new FileStateStore({ filePath: config.stateFile });
  const manager = new ServiceManager({ config, caddy, store, downloader: makeDownloader('v1'), logger: quietLogger });
  try {
    const ok = await manager.deploy({ route: '/good', repo: 'owner/good', startCmd: 'node server.js' });
    const stored = await store.load();
    stored.push({
      ...stored[0],
      route: '/bad',
      startCmd: 'node -e "process.exit(3)"',
      updatedAt: undefined,
    });
    await store.save(stored);
    await manager.shutdown();

    const log = [];
    const caddy2 = makeFakeCaddy();
    const manager2 = new ServiceManager({
      config,
      caddy: caddy2,
      store,
      downloader: makeDownloader('v1'),
      logger: { log: (m) => log.push(m), error: (m) => log.push(m), warn: (m) => log.push(m) },
    });
    try {
      const summary = await manager2.rehydrate();
      assert.equal(summary.total, 2);
      assert.equal(summary.restored, 1);
      assert.equal(summary.failed, 1);
      const routes = manager2.getRoutes();
      const good = routes.find((r) => r.route === '/good');
      const bad = routes.find((r) => r.route === '/bad');
      assert.equal(good.status, 'running');
      assert.equal(good.createdAt, stored.find((r) => r.route === '/good').createdAt);
      assert.equal(bad.status, 'error');
      assert.ok(bad.error);
      assert.equal(caddy2.routes.has('zlambda-svc-good'), true);
      assert.equal(caddy2.routes.has('zlambda-svc-bad'), false);
      // Old port reused after restart is fine; new process is running.
      assert.equal(await fetchText(good.port), 'v1');
      // Failed boot leaves its definition persisted for retry/delete.
      assert.equal((await store.load()).length, 2);
      assert.ok(ok.port);
      // Removing the failed service deletes it from definitions and persisted state.
      await manager2.remove('/bad');
      assert.equal((await store.load()).length, 1);
      assert.equal(manager2.getRoutes().length, 1);
      assert.equal(await pathExists(path.join(config.servicesDir, 'bad')), false);
      const goodRuntime = manager2.active.get('/good');
      assert.equal(goodRuntime.rootDir, path.join(config.servicesDir, 'good'));
      assert.equal(path.dirname(path.dirname(goodRuntime.dir)), goodRuntime.rootDir);
    } finally {
      await manager2.shutdown();
    }
  } finally {
    try { await manager.shutdown(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
});
