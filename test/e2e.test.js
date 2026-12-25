import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { CaddyClient, writeInitialConfig, spawnCaddy, stopCaddy } from '../src/caddy.js';
import { createStateStore } from '../src/state/index.js';
import { ServiceManager } from '../src/service-manager.js';
import { startControlServer } from '../src/control-server.js';
import { AuthService, MemoryUserStore } from '../src/auth.js';
import { DatabaseManager } from '../src/database-manager.js';
import { DbTelemetry } from '../src/db-telemetry.js';
import { createFakeFirestore } from '../test-helpers/fake-firestore.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CADDY_BIN = path.join(ROOT_DIR, 'bin', 'caddy');
const EGET_BIN = path.join(ROOT_DIR, 'bin', 'eget');
const HAS_BINARIES = existsSync(CADDY_BIN) && existsSync(EGET_BIN);

const OAUTH_SECRET = 'e2e-oauth-secret-0123456789';
const FIREBASE_PROJECT_ID = 'zlambda-e2e';
const FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
  project_id: FIREBASE_PROJECT_ID,
  client_email: 'zlambda-firestore@zlambda-e2e.iam.gserviceaccount.com',
  private_key: 'test-placeholder-private-key',
});
const E2E_USER_EMAIL = 'admin@example.com';
const E2E_USER_PASSWORD = 'test-password-123';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SERVER_SOURCE = `import http from 'node:http';
const port = Number(process.env.PORT);
const host = process.env.HOST || '127.0.0.1';
const server = http.createServer((req, res) => {
  const body = JSON.stringify({
    path: req.url,
    version: process.env.APP_VERSION || null,
    prefix: req.headers['x-forwarded-prefix'] || null,
    leakedOauth: process.env.OAUTH_SECRET ?? null,
    leakedFirebase: process.env.FIREBASE_SERVICE_ACCOUNT_JSON ?? null,
    leakedBootstrap: process.env.BOOTSTRAP_PASSWORD ?? null,
    leakedGithub: process.env.GITHUB_TOKEN ?? null,
  });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(body);
});
server.listen(port, host, () => console.log('fake ready'));
`;

function listenServer(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

async function getFreePort() {
  const srv = net.createServer();
  await listenServer(srv, 0);
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function reservePorts() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const servers = [];
    try {
      const base = await getFreePort();
      if (base + 3 > 65535) continue;
      for (let i = 0; i < 4; i += 1) {
        const s = net.createServer();
        await listenServer(s, base + i);
        servers.push(s);
      }
      const picked = [];
      while (picked.length < 3) {
        const p = await getFreePort();
        if (p >= base && p <= base + 3) continue;
        if (picked.includes(p)) continue;
        const s = net.createServer();
        await listenServer(s, p);
        servers.push(s);
        picked.push(p);
      }
      return { publicPort: picked[0], controlPort: picked[1], caddyAdminPort: picked[2], portStart: base };
    } catch {
      // retry
    } finally {
      await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
    }
  }
  throw new Error('Could not reserve free ports for e2e test');
}

async function rawRequest(port, { method = 'GET', path: reqPath, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function readJsonResponse(res) {
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { res, status: res.status, headers: res.headers, text, json };
}

async function waitFor(fn, { timeoutMs = 10000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = null;
    } catch (err) {
      if (err && err.fatal) throw err;
      lastError = err;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`);
    }
    await sleep(intervalMs);
  }
}

function makePkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function decodeTokenPayload(token) {
  const [body] = String(token).split('.');
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
}

function cookiePairFromResponse(res) {
  const setCookie = res.headers.get('set-cookie');
  if (!setCookie) return null;
  return setCookie.split(';')[0];
}

test(
  'e2e: Caddy gateway, cookie auth, control plane, OAuth consent, MCP tools, restart and rehydration',
  { skip: HAS_BINARIES ? false : 'bin/caddy or bin/eget missing; run npm run build' },
  async (t) => {
    const { publicPort, controlPort, caddyAdminPort, portStart } = await reservePorts();
    const tmpBase = existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
    const tmpDir = await mkdtemp(path.join(tmpBase, 'zlambda-e2e-'));
    const stateDir = path.join(tmpDir, 'state');
    const servicesDir = path.join(tmpDir, 'services');
    const publicBase = `http://127.0.0.1:${publicPort}`;

    const config = loadConfig({
      OAUTH_SECRET,
      FIREBASE_PROJECT_ID,
      FIREBASE_SERVICE_ACCOUNT_JSON,
      PORT: String(publicPort),
      CONTROL_PORT: String(controlPort),
      CADDY_ADMIN_PORT: String(caddyAdminPort),
      STATE_BACKEND: 'file',
      STATE_FILE: path.join(stateDir, 'state.json'),
      STATE_DIR: stateDir,
      SERVICES_DIR: servicesDir,
      CADDY_BIN,
      EGET_BIN,
      PUBLIC_URL: publicBase,
      PORT_START: String(portStart),
      PORT_END: String(portStart + 3),
      MAX_SERVICES: '3',
      HEALTH_TIMEOUT_MS: '5000',
      HEALTH_INTERVAL_MS: '100',
      STOP_GRACE_MS: '1000',
      RESTART_BASE_DELAY_MS: '100',
      RESTART_MAX_DELAY_MS: '500',
      DOWNLOAD_TIMEOUT_MS: '10000',
      CADDY_READY_TIMEOUT_MS: '10000',
    });

    const logLines = [];
    const logger = {
      log: (...args) => {
        logLines.push(args.join(' '));
        if (logLines.length > 4000) logLines.shift();
      },
      error: (...args) => {
        logLines.push(args.join(' '));
        if (logLines.length > 4000) logLines.shift();
      },
      warn: (...args) => {
        logLines.push(args.join(' '));
        if (logLines.length > 4000) logLines.shift();
      },
    };

    // Parent env includes decoy secrets to prove service processes never inherit them.
    const serviceBaseEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME || '/tmp',
      OAUTH_SECRET: 'decoy-oauth-secret',
      FIREBASE_SERVICE_ACCOUNT_JSON: '{"project_id":"decoy","client_email":"decoy@example.com","private_key":"decoy"}',
      FIREBASE_PROJECT_ID: 'decoy-project',
      BOOTSTRAP_PASSWORD: 'decoy-bootstrap-password',
      GITHUB_TOKEN: 'ghp_decoy_token',
    };

    const fakeDownloader = async ({ destDir }) => {
      await mkdir(destDir, { recursive: true });
      await writeFile(path.join(destDir, 'server.mjs'), SERVER_SOURCE, 'utf8');
    };

    let caddyProc = null;
    let caddy = null;
    let manager = null;
    let control = null;
    let store = null;
    let auth = null;
    let databases = null;
    const dbTelemetry = new DbTelemetry({
      ttlMs: config.dbCacheTtlMs,
      maxEntries: config.dbCacheMaxEntries,
    });
    const fakeFirestore = createFakeFirestore({
      onRequest: (event) => dbTelemetry.recordFirestore(event.kind),
    });

    t.after(async () => {
      try {
        if (manager) await manager.shutdown();
      } catch {
        // ignore
      }
      try {
        if (control) await control.close();
      } catch {
        // ignore
      }
      try {
        if (databases) await databases.close();
      } catch {
        // ignore
      }
      try {
        if (auth) await auth.close();
      } catch {
        // ignore
      }
      try {
        await stopCaddy(caddyProc, { timeoutMs: 3000, logger: { log() {}, error() {}, warn() {} } });
      } catch {
        // ignore
      }
      try {
        await rm(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });

    const makeManager = () => new ServiceManager({
      config,
      caddy,
      store,
      downloader: fakeDownloader,
      logger,
      baseEnv: serviceBaseEnv,
    });

    let sessionCookie = '';
    const sessionTokenRing = [];
    const accessTokenRing = [];

    async function publicJson(pathname, init = {}) {
      const res = await fetch(`${publicBase}${pathname}`, init);
      return readJsonResponse(res);
    }

    async function adminJson(pathname, {
      method = 'GET',
      body,
      headers = {},
      base = publicBase,
      noOrigin = false,
    } = {}) {
      const init = { method, headers: { ...headers } };
      if (sessionCookie) init.headers.Cookie = sessionCookie;
      const hasOriginHeader = Object.keys(init.headers).some((k) => k.toLowerCase() === 'origin');
      if (method !== 'GET' && method !== 'HEAD' && !noOrigin && !hasOriginHeader) {
        init.headers.Origin = publicBase;
      }
      if (body !== undefined) {
        init.body = JSON.stringify(body);
        init.headers['Content-Type'] = 'application/json';
      }
      const res = await fetch(`${base}${pathname}`, init);
      return readJsonResponse(res);
    }

    async function login(email, password, { origin = publicBase, omitOrigin = false, headers = {} } = {}) {
      const reqHeaders = { 'Content-Type': 'application/json', ...headers };
      if (!omitOrigin) reqHeaders.Origin = origin;
      const out = await publicJson('/auth/login', {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({ email, password }),
      });
      return out;
    }

    // ---------------- start the stack ----------------
    const configPath = await writeInitialConfig(config);
    caddyProc = await spawnCaddy({ config, configPath, logger });
    caddy = new CaddyClient({
      baseUrl: config.caddyAdminUrl,
      controlPort: config.controlPort,
    });
    await caddy.waitReady(config.caddyReadyTimeoutMs);
    store = createStateStore(config, { logger });
    auth = new AuthService({ store: new MemoryUserStore(), logger });
    await auth.init();
    await auth.seedUser({ email: E2E_USER_EMAIL, password: E2E_USER_PASSWORD });
    databases = new DatabaseManager({ config, firestore: fakeFirestore, logger, telemetry: dbTelemetry });
    await databases.init();
    manager = makeManager();
    control = await startControlServer({ config, manager, auth, databases, logger });
    await caddy.ensureControlRoutes();
    const initialSummary = await manager.rehydrate();
    assert.deepEqual(initialSummary, { total: 0, restored: 0, failed: 0 });

    // ---------------- 1. cookie auth + UI through Caddy ----------------
    {
      const noAuth = await fetch(`${publicBase}/_admin/routes`);
      assert.equal(noAuth.status, 401);
      const noAuthBody = await noAuth.json();
      assert.equal(noAuthBody.error, 'unauthorized');
      assert.equal(noAuth.headers.get('x-content-type-options'), 'nosniff');

      const bearerOnly = await fetch(`${publicBase}/_admin/routes`, {
        headers: { Authorization: 'Bearer anything-at-all-0123456789' },
      });
      assert.equal(bearerOnly.status, 401);

      const directNoAuth = await fetch(`http://127.0.0.1:${controlPort}/_admin/routes`);
      assert.equal(directNoAuth.status, 401);
      assert.equal((await directNoAuth.json()).error, 'unauthorized');

      // Auth endpoint method/body validation.
      const loginGet = await fetch(`${publicBase}/auth/login`);
      assert.equal(loginGet.status, 405);
      const badJsonLogin = await publicJson('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: publicBase },
        body: '{not json',
      });
      assert.equal(badJsonLogin.status, 400);
      assert.equal(badJsonLogin.json.error, 'invalid_json');
      const arrayLogin = await publicJson('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: publicBase },
        body: '[]',
      });
      assert.equal(arrayLogin.status, 400);
      const unknownAuth = await publicJson('/auth/nope');
      assert.equal(unknownAuth.status, 404);

      // Wrong credentials return generic 401 with no cookie.
      const wrongPassword = await login(E2E_USER_EMAIL, 'wrong-password-123');
      assert.equal(wrongPassword.status, 401);
      assert.deepEqual(wrongPassword.json, { error: 'invalid_credentials' });
      assert.equal(wrongPassword.headers.get('set-cookie'), null);
      const wrongEmail = await login('missing@example.com', E2E_USER_PASSWORD);
      assert.equal(wrongEmail.status, 401);
      assert.deepEqual(wrongEmail.json, { error: 'invalid_credentials' });

      // Cross-origin login is rejected before touching credentials.
      const crossOriginLogin = await login(E2E_USER_EMAIL, E2E_USER_PASSWORD, { origin: 'https://evil.example' });
      assert.equal(crossOriginLogin.status, 403);
      assert.deepEqual(crossOriginLogin.json, { error: 'cross_origin_request' });
      assert.equal(crossOriginLogin.headers.get('set-cookie'), null);

      // Missing Origin/Referer/Sec-Fetch-Site evidence fails closed.
      const noOriginLogin = await login(E2E_USER_EMAIL, E2E_USER_PASSWORD, { omitOrigin: true });
      assert.equal(noOriginLogin.status, 403);
      assert.deepEqual(noOriginLogin.json, { error: 'cross_origin_request' });
      assert.equal(noOriginLogin.headers.get('set-cookie'), null);

      // Sec-Fetch-Site: cross-site without Origin is also rejected.
      const crossSiteLogin = await login(E2E_USER_EMAIL, E2E_USER_PASSWORD, {
        omitOrigin: true,
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(crossSiteLogin.status, 403);
      assert.deepEqual(crossSiteLogin.json, { error: 'cross_origin_request' });

      const loginRes = await login(E2E_USER_EMAIL, E2E_USER_PASSWORD, { origin: publicBase });
      assert.equal(loginRes.status, 200, loginRes.text);
      assert.equal(loginRes.headers.get('cache-control'), 'no-store');
      assert.equal(loginRes.headers.get('access-control-allow-origin'), null);
      assert.equal(loginRes.json.ok, true);
      assert.equal(loginRes.json.user.email, E2E_USER_EMAIL);
      assert.equal(typeof loginRes.json.user.id, 'string');
      const setCookie = loginRes.headers.get('set-cookie');
      assert.ok(setCookie.startsWith('zsession='));
      assert.ok(setCookie.includes('; Path=/'));
      assert.ok(setCookie.includes('; HttpOnly'));
      assert.ok(setCookie.includes('; SameSite=Lax'));
      assert.ok(setCookie.includes('; Max-Age='));
      assert.equal(setCookie.includes('; Secure'), false);
      sessionCookie = cookiePairFromResponse(loginRes);
      const sessionToken = sessionCookie.slice('zsession='.length);
      assert.ok(sessionToken.length >= 40);
      sessionTokenRing.push(sessionToken);

      const me = await publicJson('/auth/me', { headers: { Cookie: sessionCookie } });
      assert.equal(me.status, 200);
      assert.equal(me.json.user.email, E2E_USER_EMAIL);
      const meNoAuth = await publicJson('/auth/me');
      assert.equal(meNoAuth.status, 401);
      assert.equal(meNoAuth.json.error, 'unauthorized');
      const meBadCookie = await publicJson('/auth/me', { headers: { Cookie: 'zsession=not-a-real-session-token' } });
      assert.equal(meBadCookie.status, 401);

      const valid = await adminJson('/_admin/routes');
      assert.equal(valid.status, 200);
      assert.deepEqual(valid.json, { routes: [] });
      assert.equal(valid.headers.get('x-content-type-options'), 'nosniff');
      const wrongCookie = await publicJson('/_admin/routes', {
        headers: { Cookie: 'zsession=wrong-session-token-value' },
      });
      assert.equal(wrongCookie.status, 401);

      const directWithCookie = await adminJson('/_admin/routes', { base: `http://127.0.0.1:${controlPort}` });
      assert.equal(directWithCookie.status, 200);
      assert.deepEqual(directWithCookie.json, { routes: [] });

      // Cross-origin state-changing request with a valid cookie is rejected.
      const crossOriginDeploy = await adminJson('/_admin/deploy', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
        body: { route: '/evil', repo: 'owner/evil', startCmd: 'node server.mjs' },
      });
      assert.equal(crossOriginDeploy.status, 403);
      assert.deepEqual(crossOriginDeploy.json, { error: 'cross_origin_request' });
      const crossSiteDeploy = await adminJson('/_admin/deploy', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
        noOrigin: true,
        body: { route: '/evil2', repo: 'owner/evil', startCmd: 'node server.mjs' },
      });
      assert.equal(crossSiteDeploy.status, 403);
      const noEvidenceDeploy = await adminJson('/_admin/deploy', {
        method: 'POST',
        noOrigin: true,
        body: { route: '/evil3', repo: 'owner/evil', startCmd: 'node server.mjs' },
      });
      assert.equal(noEvidenceDeploy.status, 403);
      assert.deepEqual(noEvidenceDeploy.json, { error: 'cross_origin_request' });
      const routesAfterCross = await adminJson('/_admin/routes');
      assert.deepEqual(routesAfterCross.json, { routes: [] });

      // Cross-origin / no-evidence logout is rejected; valid logout clears cookie and invalidates session.
      const badLogout = await publicJson('/auth/logout', {
        method: 'POST',
        headers: { Cookie: sessionCookie, Origin: 'https://evil.example' },
      });
      assert.equal(badLogout.status, 403);
      assert.equal((await publicJson('/auth/me', { headers: { Cookie: sessionCookie } })).status, 200);
      const noEvidenceLogout = await publicJson('/auth/logout', {
        method: 'POST',
        headers: { Cookie: sessionCookie },
      });
      assert.equal(noEvidenceLogout.status, 403);
      assert.deepEqual(noEvidenceLogout.json, { error: 'cross_origin_request' });
      assert.equal((await publicJson('/auth/me', { headers: { Cookie: sessionCookie } })).status, 200);
      // Sec-Fetch-Site: same-origin alone is accepted evidence.
      const logout = await publicJson('/auth/logout', {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'Sec-Fetch-Site': 'same-origin' },
      });
      assert.equal(logout.status, 200);
      assert.deepEqual(logout.json, { ok: true });
      const clearCookie = logout.headers.get('set-cookie');
      assert.ok(clearCookie.startsWith('zsession=;'));
      assert.ok(clearCookie.includes('Max-Age=0'));
      assert.ok(clearCookie.includes('HttpOnly'));
      assert.ok(clearCookie.includes('SameSite=Lax'));
      const afterLogout = await publicJson('/_admin/routes', { headers: { Cookie: sessionCookie } });
      assert.equal(afterLogout.status, 401);
      const meAfterLogout = await publicJson('/auth/me', { headers: { Cookie: sessionCookie } });
      assert.equal(meAfterLogout.status, 401);
      sessionCookie = '';

      // API-style login with explicit same-origin Origin works.
      const relogin = await login(E2E_USER_EMAIL, E2E_USER_PASSWORD);
      assert.equal(relogin.status, 200, relogin.text);
      sessionCookie = cookiePairFromResponse(relogin);
      sessionTokenRing.push(sessionCookie.slice('zsession='.length));
      const reloginMe = await publicJson('/auth/me', { headers: { Cookie: sessionCookie } });
      assert.equal(reloginMe.status, 200);
      assert.equal(reloginMe.json.user.email, E2E_USER_EMAIL);

      const home = await fetch(`${publicBase}/`);
      assert.equal(home.status, 200);
      assert.match(home.headers.get('content-type'), /^text\/html/);
      const homeHtml = await home.text();
      assert.ok(homeHtml.includes('ZLAMBDA'));
      assert.ok(home.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
      assert.equal(home.headers.get('x-frame-options'), 'DENY');

      const appJs = await fetch(`${publicBase}/ui/app.js`);
      assert.equal(appJs.status, 200);
      assert.match(appJs.headers.get('content-type'), /javascript/);
      const appJsText = await appJs.text();
      assert.ok(appJsText.includes('ZLAMBDA'));

      const traversal = await rawRequest(publicPort, { path: '/ui/../src/index.js' });
      assert.equal(traversal.body.includes('loadConfig'), false);
      assert.equal(traversal.body.includes('createControlServer'), false);
      assert.ok(
        traversal.status === 404 || traversal.body.trim() === '',
        `unexpected traversal response ${traversal.status}: ${traversal.body.slice(0, 80)}`,
      );
      const traversalDirect = await rawRequest(controlPort, { path: '/ui/../src/index.js' });
      assert.equal(traversalDirect.status, 404);
      assert.equal(traversalDirect.body.includes('loadConfig'), false);
      const encodedTraversal = await rawRequest(controlPort, { path: '/ui/%2e%2e%2fsrc%2findex.js' });
      assert.equal(encodedTraversal.status, 404);

      // /auth/* must be reachable through Caddy's public proxy.
      const loginViaCaddy = await fetch(`${publicBase}/auth/me`, { headers: { Cookie: sessionCookie } });
      assert.equal(loginViaCaddy.status, 200);
    }

    // ---------------- 2. deploy app1 through Caddy ----------------
    const app1Def = (env) => ({
      route: '/app1',
      repo: 'owner/repo',
      tag: 'latest',
      asset: 'linux-amd64',
      startCmd: 'node server.mjs',
      env,
    });
    let firstRoute;
    {
      const deploy = await adminJson('/_admin/deploy', { method: 'POST', body: app1Def({ APP_VERSION: 'v1' }) });
      assert.equal(deploy.status, 200, deploy.text);
      firstRoute = deploy.json.route;
      assert.equal(firstRoute.route, '/app1');
      assert.equal(firstRoute.status, 'running');
      assert.ok(Number.isInteger(firstRoute.port));
      assert.ok(firstRoute.pid > 0);
      assert.equal(firstRoute.env.APP_VERSION, 'v1');

      const hello = await publicJson('/app1/hello?x=1');
      assert.equal(hello.status, 200, hello.text);
      assert.deepEqual(hello.json, {
        path: '/hello?x=1',
        version: 'v1',
        prefix: '/app1',
        leakedOauth: null,
        leakedFirebase: null,
        leakedBootstrap: null,
        leakedGithub: null,
      });
      const root = await publicJson('/app1');
      assert.equal(root.status, 200);
      assert.equal(root.json.path, '/');
      assert.equal(root.json.version, 'v1');

      const state = JSON.parse(await readFile(config.stateFile, 'utf8'));
      assert.equal(state.version, 1);
      assert.equal(state.routes.length, 1);
      assert.equal(state.routes[0].route, '/app1');
      assert.equal(state.routes[0].env.APP_VERSION, 'v1');
    }

    // ---------------- 3. replace app1 with v2 ----------------
    let secondRoute;
    {
      const deploy = await adminJson('/_admin/deploy', { method: 'POST', body: app1Def({ APP_VERSION: 'v2' }) });
      assert.equal(deploy.status, 200, deploy.text);
      secondRoute = deploy.json.route;
      assert.equal(secondRoute.route, '/app1');
      assert.equal(secondRoute.status, 'running');
      assert.notEqual(secondRoute.port, firstRoute.port);

      const root = await publicJson('/app1/');
      assert.equal(root.status, 200);
      assert.equal(root.json.version, 'v2');
      await assert.rejects(() => fetch(`http://127.0.0.1:${firstRoute.port}/`));

      const state = JSON.parse(await readFile(config.stateFile, 'utf8'));
      assert.equal(state.routes.length, 1);
      assert.equal(state.routes[0].route, '/app1');
      assert.equal(state.routes[0].env.APP_VERSION, 'v2');
      assert.equal(state.routes[0].port, undefined);

      const routes = await adminJson('/_admin/routes');
      assert.equal(routes.status, 200);
      assert.equal(routes.json.routes.length, 1);
      assert.equal(routes.json.routes[0].port, secondRoute.port);
      assert.equal(routes.json.routes[0].env.APP_VERSION, 'v2');
    }

    // ---------------- 4. auto-restart after SIGKILL ----------------
    {
      const beforePid = secondRoute.pid;
      process.kill(-beforePid, 'SIGKILL');
      const restarted = await waitFor(async () => {
        const routes = await adminJson('/_admin/routes');
        if (routes.status !== 200 || !routes.json) return false;
        const entry = routes.json.routes.find((r) => r.route === '/app1');
        if (!entry || entry.restarts < 1) return false;
        if (entry.status !== 'running' || !entry.pid || entry.pid === beforePid) return false;
        const root = await publicJson('/app1/');
        if (root.status !== 200 || !root.json || root.json.version !== 'v2') return false;
        return entry;
      }, { timeoutMs: 8000, intervalMs: 100, label: 'service auto-restart' });
      assert.ok(restarted.restarts >= 1);
      assert.notEqual(restarted.pid, beforePid);
    }

    // ---------------- 5. OAuth consent + MCP through Caddy ----------------
    {
      const prm = await publicJson('/.well-known/oauth-protected-resource');
      assert.equal(prm.status, 200);
      assert.equal(prm.json.resource, `${publicBase}/mcp`);
      assert.deepEqual(prm.json.authorization_servers, [publicBase]);
      assert.ok(prm.json.scopes_supported.includes('mcp:deploy'));
      assert.equal(prm.headers.get('access-control-allow-origin'), '*');
      assert.ok(prm.headers.get('cache-control').includes('max-age=300'));
      const prmMcp = await publicJson('/.well-known/oauth-protected-resource/mcp');
      assert.equal(prmMcp.status, 200);
      assert.equal(prmMcp.json.resource, `${publicBase}/mcp`);

      const asm = await publicJson('/.well-known/oauth-authorization-server');
      assert.equal(asm.status, 200);
      assert.equal(asm.json.issuer, publicBase);
      assert.equal(asm.json.authorization_endpoint, `${publicBase}/oauth/authorize`);
      assert.equal(asm.json.token_endpoint, `${publicBase}/oauth/token`);
      assert.equal(asm.json.registration_endpoint, `${publicBase}/oauth/register`);
      assert.deepEqual(asm.json.code_challenge_methods_supported, ['S256']);
      assert.deepEqual(asm.json.response_types_supported, ['code']);
      assert.ok(asm.json.grant_types_supported.includes('authorization_code'));
      assert.ok(asm.json.grant_types_supported.includes('refresh_token'));
      assert.ok(asm.json.token_endpoint_auth_methods_supported.includes('none'));
      const asmMcp = await publicJson('/.well-known/oauth-authorization-server/mcp');
      assert.equal(asmMcp.status, 200);
      assert.equal(asmMcp.json.issuer, publicBase);

      const redirectUri = 'http://127.0.0.1:9/callback';
      const dcr = await publicJson('/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'E2E Agent',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
        }),
      });
      assert.equal(dcr.status, 201, dcr.text);
      assert.equal(dcr.headers.get('access-control-allow-origin'), '*');
      const client = dcr.json;
      assert.equal(typeof client.client_id, 'string');
      assert.equal(client.client_name, 'E2E Agent');
      assert.deepEqual(client.redirect_uris, [redirectUri]);
      assert.equal(client.token_endpoint_auth_method, 'none');
      assert.equal(client.scope, 'mcp:deploy');
      assert.equal('client_secret' in client, false);

      const { verifier, challenge } = makePkce();
      const state = 'e2e-state';
      const resource = `${publicBase}/mcp`;
      const authParams = {
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: redirectUri,
        scope: 'mcp:deploy',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource,
      };

      // Signed-out consent page asks for account email/password, never an admin secret.
      const authorizeUrl = `${publicBase}/oauth/authorize?${new URLSearchParams(authParams)}`;
      const consent = await fetch(authorizeUrl, { redirect: 'manual' });
      assert.equal(consent.status, 200);
      assert.match(consent.headers.get('content-type'), /^text\/html/);
      const consentHtml = await consent.text();
      assert.ok(consentHtml.includes('E2E Agent'));
      assert.ok(consentHtml.includes(redirectUri));
      assert.ok(consentHtml.includes('mcp:deploy'));
      assert.ok(consentHtml.includes(resource));
      assert.ok(consentHtml.includes('action="/oauth/authorize"'));
      assert.ok(consentHtml.includes('name="email"'));
      assert.ok(consentHtml.includes('type="email"'));
      assert.ok(consentHtml.includes('name="password"'));
      assert.ok(consentHtml.includes('type="password"'));
      assert.ok(consentHtml.includes('autocomplete="username"'));
      assert.ok(consentHtml.includes('autocomplete="current-password"'));
      assert.equal(consentHtml.includes('admin_secret'), false);
      assert.equal(/admin[_ ]?secret/i.test(consentHtml), false);
      const csp = consent.headers.get('content-security-policy');
      assert.ok(csp.includes("default-src 'self'"));
      assert.ok(csp.includes("form-action 'self'"));
      assert.ok(csp.includes("script-src 'self'"));

      const authorizePost = (fields, { headers = {}, cookie } = {}) => fetch(`${publicBase}/oauth/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: publicBase,
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body: new URLSearchParams({ ...authParams, ...fields }),
      });

      // Missing credentials on approve re-renders with 401.
      const noCreds = await authorizePost({ decision: 'approve' });
      assert.equal(noCreds.status, 401);
      const noCredsHtml = await noCreds.text();
      assert.ok(noCredsHtml.includes('SIGN IN TO AUTHORIZE'));
      assert.ok(noCredsHtml.includes('name="email"'));
      assert.equal(noCredsHtml.includes('admin_secret'), false);

      // Wrong password re-renders 401 with login error and no cookie.
      const wrongConsent = await authorizePost({
        decision: 'approve',
        email: E2E_USER_EMAIL,
        password: 'wrong-password-999',
      });
      assert.equal(wrongConsent.status, 401);
      const wrongConsentHtml = await wrongConsent.text();
      assert.ok(wrongConsentHtml.includes('ACCESS DENIED — INVALID EMAIL OR PASSWORD'));
      assert.ok(wrongConsentHtml.includes('E2E Agent'));
      assert.ok(wrongConsentHtml.includes(redirectUri));
      assert.equal(wrongConsentHtml.includes('admin_secret'), false);
      assert.equal(wrongConsent.headers.get('set-cookie'), null);

      // Cross-origin consent POST is rejected.
      const crossConsent = await authorizePost({
        decision: 'approve',
        email: E2E_USER_EMAIL,
        password: E2E_USER_PASSWORD,
      }, { headers: { Origin: 'https://evil.example' } });
      assert.equal(crossConsent.status, 403);
      const crossConsentBody = await crossConsent.text();
      assert.equal(crossConsentBody.includes('cross_origin_request'), true);

      // Correct credentials: 302 with code + new session cookie.
      const approved = await authorizePost({
        decision: 'approve',
        email: E2E_USER_EMAIL,
        password: E2E_USER_PASSWORD,
      });
      assert.equal(approved.status, 302);
      const consentSetCookie = approved.headers.get('set-cookie');
      assert.ok(consentSetCookie && consentSetCookie.startsWith('zsession='));
      assert.ok(consentSetCookie.includes('HttpOnly'));
      assert.ok(consentSetCookie.includes('SameSite=Lax'));
      assert.ok(consentSetCookie.includes('Max-Age='));
      const consentCookie = cookiePairFromResponse(approved);
      sessionTokenRing.push(consentCookie.slice('zsession='.length));
      const location = approved.headers.get('location');
      assert.ok(location.startsWith(redirectUri));
      const callback = new URL(location);
      assert.equal(callback.searchParams.get('state'), state);
      assert.equal(callback.searchParams.get('iss'), publicBase);
      const code = callback.searchParams.get('code');
      assert.equal(typeof code, 'string');
      assert.ok(code.length > 20);

      const tokenRes = await publicJson('/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: client.client_id,
          code_verifier: verifier,
          resource,
        }),
      });
      assert.equal(tokenRes.status, 200, tokenRes.text);
      assert.match(tokenRes.headers.get('content-type'), /^application\/json/);
      assert.equal(tokenRes.headers.get('cache-control'), 'no-store');
      assert.equal(tokenRes.headers.get('pragma'), 'no-cache');
      assert.equal(tokenRes.headers.get('access-control-allow-origin'), '*');
      const tokens = tokenRes.json;
      assert.equal(tokens.token_type, 'Bearer');
      assert.equal(tokens.expires_in, 3600);
      assert.equal(tokens.scope, 'mcp:deploy');
      assert.equal(typeof tokens.access_token, 'string');
      assert.equal(typeof tokens.refresh_token, 'string');
      assert.equal(decodeTokenPayload(tokens.access_token).sub, E2E_USER_EMAIL);
      assert.equal(decodeTokenPayload(tokens.refresh_token).sub, E2E_USER_EMAIL);
      accessTokenRing.push(tokens.access_token);

      // Code replay fails with 400 invalid_grant and no-store headers.
      const replay = await publicJson('/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: client.client_id,
          code_verifier: verifier,
        }),
      });
      assert.equal(replay.status, 400);
      assert.equal(replay.json.error, 'invalid_grant');
      assert.equal(replay.headers.get('cache-control'), 'no-store');
      assert.equal(replay.headers.get('pragma'), 'no-cache');

      // Signed-in consent (cookie only, no password fields) approves without re-login.
      const { verifier: verifier2, challenge: challenge2 } = makePkce();
      const signedInParams = {
        ...authParams,
        code_challenge: challenge2,
        state: 'e2e-state-signed-in',
      };
      const signedInUrl = `${publicBase}/oauth/authorize?${new URLSearchParams(signedInParams)}`;
      const signedInPage = await fetch(signedInUrl, { headers: { Cookie: consentCookie } });
      assert.equal(signedInPage.status, 200);
      const signedInHtml = await signedInPage.text();
      assert.ok(signedInHtml.includes('SIGNED IN AS'));
      assert.ok(signedInHtml.includes(E2E_USER_EMAIL));
      assert.equal(signedInHtml.includes('name="email"'), false);
      assert.equal(signedInHtml.includes('name="password"'), false);
      assert.equal(signedInHtml.includes('admin_secret'), false);
      const signedInPost = await fetch(`${publicBase}/oauth/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: publicBase,
          Cookie: consentCookie,
        },
        body: new URLSearchParams({ ...signedInParams, decision: 'approve' }),
      });
      assert.equal(signedInPost.status, 302);
      const signedInLoc = new URL(signedInPost.headers.get('location'));
      assert.equal(signedInLoc.searchParams.get('state'), 'e2e-state-signed-in');
      const code2 = signedInLoc.searchParams.get('code');
      assert.equal(typeof code2, 'string');
      const tokenRes2 = await publicJson('/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code2,
          redirect_uri: redirectUri,
          client_id: client.client_id,
          code_verifier: verifier2,
        }),
      });
      assert.equal(tokenRes2.status, 200, tokenRes2.text);
      assert.equal(decodeTokenPayload(tokenRes2.json.access_token).sub, E2E_USER_EMAIL);

      async function mcpCall(token, message, extraHeaders = {}) {
        const headers = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...extraHeaders,
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(`${publicBase}/mcp`, {
          method: 'POST',
          headers,
          body: JSON.stringify(message),
        });
        return readJsonResponse(res);
      }
      let rpcId = 0;
      async function callTool(token, name, args = {}) {
        rpcId += 1;
        const out = await mcpCall(token, {
          jsonrpc: '2.0',
          id: rpcId,
          method: 'tools/call',
          params: { name, arguments: args },
        });
        assert.equal(out.status, 200, `tools/call ${name} status ${out.status}: ${out.text}`);
        assert.ok(out.json && out.json.result, `tools/call ${name} missing result: ${out.text}`);
        assert.notEqual(out.json.result.isError, true, `tools/call ${name} tool error: ${out.text}`);
        return JSON.parse(out.json.result.content[0].text);
      }

      const init = await mcpCall(tokens.access_token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0' } },
      });
      assert.equal(init.status, 200, init.text);
      assert.equal(init.headers.get('access-control-allow-origin'), '*');
      assert.equal(init.headers.get('mcp-protocol-version'), '2025-06-18');
      assert.equal(init.json.jsonrpc, '2.0');
      assert.equal(init.json.id, 1);
      assert.equal(init.json.result.protocolVersion, '2025-06-18');
      assert.equal(init.json.result.serverInfo.name, 'zlambda');
      assert.deepEqual(init.json.result.capabilities, { tools: { listChanged: false } });
      assert.equal(typeof init.json.result.instructions, 'string');

      const note = await mcpCall(tokens.access_token, { jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.equal(note.status, 202);
      assert.equal(note.text, '');

      const list = await mcpCall(tokens.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.equal(list.status, 200);
      assert.deepEqual(
        list.json.result.tools.map((tool) => tool.name).sort(),
        ['delete_service', 'deploy_service', 'get_dashboard_metrics', 'get_deployment', 'list_services'],
      );

      const jobSnapshot = await callTool(tokens.access_token, 'deploy_service', {
        route: '/app2',
        repo: 'owner/two',
        tag: 'latest',
        asset: 'linux-amd64',
        startCmd: 'node server.mjs',
        env: { APP_VERSION: 'v2' },
      });
      assert.equal(typeof jobSnapshot.jobId, 'string');
      assert.equal(jobSnapshot.route, '/app2');
      assert.equal(jobSnapshot.status, 'queued');

      const finishedJob = await waitFor(async () => {
        const job = await callTool(tokens.access_token, 'get_deployment', { jobId: jobSnapshot.jobId });
        if (job.status === 'succeeded') return job;
        if (job.status === 'failed') {
          const err = new Error(`deploy job failed: ${job.error}`);
          err.fatal = true;
          throw err;
        }
        return false;
      }, { timeoutMs: 10000, intervalMs: 150, label: 'app2 deploy job' });
      assert.equal(finishedJob.service.route, '/app2');
      assert.equal(finishedJob.service.status, 'running');

      const app2Root = await publicJson('/app2/');
      assert.equal(app2Root.status, 200, app2Root.text);
      assert.equal(app2Root.json.version, 'v2');
      assert.equal(app2Root.json.prefix, '/app2');
      assert.equal(app2Root.json.path, '/');

      const listed = await callTool(tokens.access_token, 'list_services');
      const listedRoutes = listed.routes.map((r) => r.route).sort();
      assert.ok(listedRoutes.includes('/app1'));
      assert.ok(listedRoutes.includes('/app2'));

      const metrics = await callTool(tokens.access_token, 'get_dashboard_metrics');
      assert.ok(metrics.totals && typeof metrics.totals.services === 'number');

      // Refresh token rotation preserves the user subject.
      const refreshRes = await publicJson('/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: client.client_id,
        }),
      });
      assert.equal(refreshRes.status, 200, refreshRes.text);
      const refreshed = refreshRes.json;
      assert.equal(refreshed.token_type, 'Bearer');
      assert.equal(refreshed.scope, 'mcp:deploy');
      assert.notEqual(refreshed.access_token, tokens.access_token);
      assert.notEqual(refreshed.refresh_token, tokens.refresh_token);
      assert.equal(decodeTokenPayload(refreshed.access_token).sub, E2E_USER_EMAIL);
      assert.equal(decodeTokenPayload(refreshed.refresh_token).sub, E2E_USER_EMAIL);
      accessTokenRing.push(refreshed.access_token);

      const reuse = await publicJson('/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: client.client_id,
        }),
      });
      assert.equal(reuse.status, 400);
      assert.equal(reuse.json.error, 'invalid_grant');

      const newAccess = refreshed.access_token;

      const missingToken = await mcpCall(null, { jsonrpc: '2.0', id: 3, method: 'ping' });
      assert.equal(missingToken.status, 401);
      const missingWww = missingToken.headers.get('www-authenticate');
      assert.ok(missingWww.includes(`resource_metadata="${publicBase}/.well-known/oauth-protected-resource"`));
      assert.equal(missingToken.json.error, 'invalid_token');

      const badToken = await mcpCall('not-a-real-token', { jsonrpc: '2.0', id: 3, method: 'ping' });
      assert.equal(badToken.status, 401);
      const badWww = badToken.headers.get('www-authenticate');
      assert.ok(badWww.includes('error="invalid_token"'));
      assert.ok(badWww.includes('resource_metadata='));

      const unknownTool = await mcpCall(newAccess, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'nonexistent_tool', arguments: {} },
      });
      assert.equal(unknownTool.status, 200);
      assert.equal(unknownTool.json.error.code, -32602);
      assert.match(unknownTool.json.error.message, /Unknown tool/);

      const deleted = await callTool(newAccess, 'delete_service', { route: '/app2' });
      assert.deepEqual(deleted, { deleted: true, route: '/app2' });
      const app2Gone = await publicJson('/app2/x');
      assert.equal(Boolean(app2Gone.json && app2Gone.json.version === 'v2'), false);
      assert.equal(app2Gone.text.includes('"v2"'), false);

      // CORS on public endpoints, none on admin/auth.
      const preflight = await fetch(`${publicBase}/mcp`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://example.test',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization, content-type',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
      assert.ok(preflight.headers.get('access-control-allow-methods').includes('POST'));
      assert.ok(preflight.headers.get('access-control-allow-headers').toLowerCase().includes('authorization'));
      assert.equal(preflight.headers.get('access-control-max-age'), '600');

      const adminOptions = await fetch(`${publicBase}/_admin/health`, { method: 'OPTIONS' });
      assert.equal(adminOptions.status, 401);
      assert.equal(adminOptions.headers.get('access-control-allow-origin'), null);
      const adminOptionsAuthenticated = await adminJson('/_admin/health', { method: 'OPTIONS' });
      assert.equal(adminOptionsAuthenticated.status, 405);
      assert.equal(adminOptionsAuthenticated.headers.get('access-control-allow-origin'), null);
    }

    // ---------------- 6. rehydrate restores app1 ----------------
    {
      await manager.shutdown();
      await control.close();
      manager = makeManager();
      control = await startControlServer({ config, manager, auth, databases, logger });
      const summary = await manager.rehydrate();
      assert.equal(summary.total, 1);
      assert.equal(summary.restored, 1);
      assert.equal(summary.failed, 0);
      const root = await publicJson('/app1/');
      assert.equal(root.status, 200, root.text);
      assert.equal(root.json.version, 'v2');
      const state = JSON.parse(await readFile(config.stateFile, 'utf8'));
      assert.equal(state.routes.length, 1);
      assert.equal(state.routes[0].route, '/app1');
      // Existing session cookie remains valid after control server restart.
      const me = await publicJson('/auth/me', { headers: { Cookie: sessionCookie } });
      assert.equal(me.status, 200);
      assert.equal(me.json.user.email, E2E_USER_EMAIL);
    }

    // ---------------- 7. admin DELETE + cap ----------------
    {
      const deleted = await adminJson('/_admin/routes/app1', { method: 'DELETE' });
      assert.equal(deleted.status, 200, deleted.text);
      assert.deepEqual(deleted.json, { deleted: true, route: '/app1' });

      const state = JSON.parse(await readFile(config.stateFile, 'utf8'));
      assert.deepEqual(state.routes, []);
      const gone = await publicJson('/app1/');
      assert.equal(Boolean(gone.json && gone.json.version === 'v2'), false);
      assert.equal(gone.text.includes('"v2"'), false);
      await assert.rejects(() => access(path.join(servicesDir, 'app1')));

      const second = await adminJson('/_admin/routes/app1', { method: 'DELETE' });
      assert.equal(second.status, 404);
      assert.ok(second.json && typeof second.json.error === 'string');

      const routes = await adminJson('/_admin/routes');
      assert.deepEqual(routes.json, { routes: [] });

      const badDelete = await adminJson('/_admin/routes/foo/bar', { method: 'DELETE' });
      assert.equal(badDelete.status, 400);

      for (const slug of ['cap1', 'cap2', 'cap3']) {
        const res = await adminJson('/_admin/deploy', {
          method: 'POST',
          headers: { Origin: publicBase },
          body: { route: `/${slug}`, repo: `owner/${slug}`, startCmd: 'node server.mjs', env: { APP_VERSION: 'v1' } },
        });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.json.route.status, 'running');
      }
      const overLimit = await adminJson('/_admin/deploy', {
        method: 'POST',
        body: { route: '/cap4', repo: 'owner/cap4', startCmd: 'node server.mjs' },
      });
      assert.equal(overLimit.status, 409);
      assert.match(overLimit.json.error, /limit/i);

      const encodedDelete = await adminJson('/_admin/routes/%2Fcap1', { method: 'DELETE' });
      assert.equal(encodedDelete.status, 200, encodedDelete.text);
      assert.deepEqual(encodedDelete.json, { deleted: true, route: '/cap1' });
      const listed = await adminJson('/_admin/routes');
      assert.deepEqual(listed.json.routes.map((r) => r.route).sort(), ['/cap2', '/cap3']);

      const health = await adminJson('/_admin/health');
      assert.equal(health.status, 200);
      assert.deepEqual(health.json, { ok: true });
      const metrics = await adminJson('/_admin/metrics');
      assert.equal(metrics.status, 200);
      assert.equal(metrics.json.totals.services, 2);
      assert.equal(metrics.json.totals.running, 2);
    }

    // ---------------- 8. database provider API through Caddy ----------------
    {
      const unauth = await publicJson('/db/v1/tables');
      assert.equal(unauth.status, 401);
      assert.equal(unauth.json.error, 'unauthorized');
      assert.equal(unauth.headers.get('www-authenticate'), 'Bearer');
      assert.equal(unauth.headers.get('access-control-allow-origin'), '*');

      const info = await publicJson('/db/v1');
      assert.equal(info.status, 200);
      assert.equal(info.json.ok, true);
      assert.equal(info.json.service, 'zlambda-db');

      const preflight = await fetch(`${publicBase}/db/v1/tables`, { method: 'OPTIONS' });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
      assert.ok(preflight.headers.get('access-control-allow-methods').includes('PATCH'));
      assert.ok(preflight.headers.get('access-control-allow-headers').includes('X-API-Key'));

      const crossOriginDb = await adminJson('/_admin/databases', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
        body: { name: 'Evil', slug: 'evil' },
      });
      assert.equal(crossOriginDb.status, 403);

      const created = await adminJson('/_admin/databases', {
        method: 'POST',
        body: { name: 'E2E DB', slug: 'e2e' },
      });
      assert.equal(created.status, 201, created.text);
      assert.equal(created.json.database.slug, 'e2e');
      assert.match(created.json.database.apiKey, /^zdb_e2e\.[A-Za-z0-9_-]{16,128}$/);
      let apiKey = created.json.database.apiKey;

      const listedDbs = await adminJson('/_admin/databases');
      assert.equal(listedDbs.status, 200);
      assert.deepEqual(listedDbs.json.databases.map((d) => d.slug), ['e2e']);
      assert.equal(listedDbs.text.includes(apiKey), false);

      const dbFetch = async (pathname, { method = 'GET', key = apiKey, headers = {}, body, bearer = false } = {}) => {
        const reqHeaders = { ...headers };
        if (key && bearer) reqHeaders.Authorization = `Bearer ${key}`;
        else if (key) reqHeaders['X-API-Key'] = key;
        const init = { method, headers: reqHeaders };
        if (body !== undefined) {
          init.body = JSON.stringify(body);
          init.headers['Content-Type'] = 'application/json';
        }
        return publicJson(pathname, init);
      };

      const createTable = await dbFetch('/db/v1/tables', {
        method: 'POST',
        body: { name: 'notes', columns: [{ name: 'title' }, { name: 'done' }] },
      });
      assert.equal(createTable.status, 201, createTable.text);
      assert.equal(createTable.json.table.name, 'notes');
      const dupTable = await dbFetch('/db/v1/tables', {
        method: 'POST',
        body: { name: 'notes', columns: [{ name: 'title' }] },
      });
      assert.equal(dupTable.status, 409);

      const tables = await dbFetch('/db/v1/tables', { bearer: true });
      assert.equal(tables.status, 200);
      assert.deepEqual(tables.json.tables.map((t) => t.name), ['notes']);

      const inserted = await dbFetch('/db/v1/tables/notes/rows', {
        method: 'POST',
        body: [
          { title: 'A', done: false },
          { title: 'B', done: false },
        ],
      });
      assert.equal(inserted.status, 201, inserted.text);
      assert.equal(inserted.json.inserted, 2);
      assert.equal(inserted.json.ids.length, 2);
      const single = await dbFetch('/db/v1/tables/notes/rows', {
        method: 'POST',
        body: { title: 'C', done: true },
      });
      assert.equal(single.status, 201);
      const rowId = single.json.ids[0];

      const rows = await dbFetch('/db/v1/tables/notes/rows?orderBy=title&order=asc');
      assert.equal(rows.status, 200);
      assert.deepEqual(rows.json.rows.map((r) => r.title), ['A', 'B', 'C']);
      // Second identical read is served from the DB read cache.
      const rowsCached = await dbFetch('/db/v1/tables/notes/rows?orderBy=title&order=asc');
      assert.equal(rowsCached.status, 200);
      assert.deepEqual(rowsCached.json.rows, rows.json.rows);

      const queried = await dbFetch('/db/v1/tables/notes/rows/query', {
        method: 'POST',
        body: { where: { done: false }, orderBy: 'title', order: 'desc', limit: 1 },
      });
      assert.equal(queried.status, 200);
      assert.deepEqual(queried.json.rows.map((r) => r.title), ['B']);

      const whereParam = encodeURIComponent(JSON.stringify({ title: 'C' }));
      const filtered = await dbFetch(`/db/v1/tables/notes/rows?where=${whereParam}`);
      assert.equal(filtered.status, 200);
      assert.equal(filtered.json.rows.length, 1);
      assert.equal(filtered.json.rows[0].done, true);

      const gotRow = await dbFetch(`/db/v1/tables/notes/rows/${rowId}`);
      assert.equal(gotRow.status, 200);
      assert.equal(gotRow.json.row.title, 'C');
      const patchedRow = await dbFetch(`/db/v1/tables/notes/rows/${rowId}`, {
        method: 'PATCH',
        body: { done: false },
      });
      assert.equal(patchedRow.status, 200);
      assert.equal(patchedRow.json.row.done, false);
      const missingRow = await dbFetch('/db/v1/tables/notes/rows/doesnotexist');
      assert.equal(missingRow.status, 404);

      const patchedMany = await dbFetch('/db/v1/tables/notes/rows', {
        method: 'PATCH',
        body: { where: { title: 'A' }, set: { done: true } },
      });
      assert.equal(patchedMany.status, 200);
      assert.equal(patchedMany.json.updated, 1);
      const deletedMany = await dbFetch('/db/v1/tables/notes/rows', {
        method: 'DELETE',
        body: { where: { done: true } },
      });
      assert.equal(deletedMany.status, 200);
      assert.equal(deletedMany.json.deleted, 1);
      const deletedRow = await dbFetch(`/db/v1/tables/notes/rows/${rowId}`, { method: 'DELETE' });
      assert.equal(deletedRow.status, 200);
      assert.equal(deletedRow.json.deleted, true);
      const deleteMissing = await dbFetch(`/db/v1/tables/notes/rows/${rowId}`, { method: 'DELETE' });
      assert.equal(deleteMissing.status, 404);

      const rotated = await adminJson('/_admin/databases/e2e/rotate-key', { method: 'POST' });
      assert.equal(rotated.status, 200);
      assert.match(rotated.json.apiKey, /^zdb_e2e\.[A-Za-z0-9_-]{16,128}$/);
      assert.notEqual(rotated.json.apiKey, apiKey);
      const oldKey = apiKey;
      apiKey = rotated.json.apiKey;
      const rejectedOld = await dbFetch('/db/v1/tables', { key: oldKey });
      assert.equal(rejectedOld.status, 401);
      assert.equal((await dbFetch('/db/v1/tables')).status, 200);

      // Repeated rotations: every new key authenticates, every previous key is rejected.
      for (let i = 0; i < 25; i += 1) {
        const previousKey = apiKey;
        const nextRotation = await adminJson('/_admin/databases/e2e/rotate-key', { method: 'POST' });
        assert.equal(nextRotation.status, 200, nextRotation.text);
        const nextKey = nextRotation.json.apiKey;
        assert.match(nextKey, /^zdb_e2e\.[A-Za-z0-9_-]{16,128}$/);
        assert.notEqual(nextKey, previousKey);
        assert.equal((await dbFetch('/db/v1/tables', { key: previousKey })).status, 401);
        assert.equal((await dbFetch('/db/v1/tables', { key: nextKey })).status, 200);
        apiKey = nextKey;
      }

      const droppedTable = await dbFetch('/db/v1/tables/notes?ifExists=true', { method: 'DELETE' });
      assert.equal(droppedTable.status, 200);
      assert.deepEqual(droppedTable.json, { dropped: true, table: 'notes' });
      assert.deepEqual((await dbFetch('/db/v1/tables')).json.tables, []);

      const deletedDb = await adminJson('/_admin/databases/e2e', { method: 'DELETE' });
      assert.equal(deletedDb.status, 200);
      assert.deepEqual(deletedDb.json, { deleted: true, slug: 'e2e' });
      assert.equal((await adminJson('/_admin/databases/e2e', { method: 'DELETE' })).status, 404);
      assert.deepEqual((await adminJson('/_admin/databases')).json.databases, []);
      assert.equal((await dbFetch('/db/v1/tables')).status, 401);

      // /_admin/metrics merges DB telemetry alongside existing service metrics.
      const metricsWithDb = await adminJson('/_admin/metrics');
      assert.equal(metricsWithDb.status, 200);
      assert.equal(metricsWithDb.json.totals.services, 2);
      const dbm = metricsWithDb.json.database;
      assert.ok(dbm && typeof dbm === 'object');
      assert.ok(dbm.requests > 0);
      assert.ok(dbm.errors > 0);
      assert.ok(dbm.cache.hits >= 1, `expected cache hits, got ${JSON.stringify(dbm.cache)}`);
      assert.ok(dbm.cache.misses >= 1);
      assert.equal(dbm.cache.ttlMs, config.dbCacheTtlMs);
      assert.equal(dbm.cache.maxEntries, config.dbCacheMaxEntries);
      assert.ok(dbm.firestore.reads > 0);
      assert.ok(dbm.firestore.writes > 0);
      assert.equal(dbm.firestore.total, dbm.firestore.reads + dbm.firestore.writes);
      assert.ok(dbm.latency.maxMs >= 0);
      assert.ok(dbm.latency.avgMs >= 0);
      assert.ok(dbm.latency.totalMs >= 0);
      for (const op of ['health', 'auth', 'tables.create', 'tables.list', 'rows.insert', 'rows.list', 'rows.query', 'rows.get', 'rows.update', 'rows.delete', 'rows.updateWhere', 'rows.deleteWhere', 'tables.drop']) {
        assert.ok(dbm.operations[op] && dbm.operations[op].calls >= 1, `missing operation telemetry: ${op}`);
        assert.equal(typeof dbm.operations[op].errors, 'number');
        assert.equal(typeof dbm.operations[op].avgMs, 'number');
        assert.equal(typeof dbm.operations[op].maxMs, 'number');
      }
      assert.ok(!Number.isNaN(Date.parse(dbm.startedAt)));
      assert.ok(typeof dbm.uptimeSeconds === 'number' && dbm.uptimeSeconds >= 0);
    }

    // ---------------- 9. loopback Firestore-emulator facade (/v1) ----------------
    {
      const loopback = `http://127.0.0.1:${controlPort}`;
      const docName = 'projects/demo-agentdm/databases/(default)/documents/clients/601236342';
      const docUrl = `${loopback}/v1/${docName}`;

      const created = await fetch(`${docUrl}?currentDocument.exists=false`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            name: { stringValue: 'AgentDM' },
            token_hash: { stringValue: 'client-hash' },
          },
        }),
      });
      assert.equal(created.status, 200, await created.clone().text());
      const createdDoc = await created.json();
      assert.equal(createdDoc.name, docName);
      assert.equal(createdDoc.fields.name.stringValue, 'AgentDM');
      assert.equal(createdDoc.fields.token_hash.stringValue, 'client-hash');
      assert.equal(typeof createdDoc.updateTime, 'string');

      const fetched = await fetch(docUrl);
      assert.equal(fetched.status, 200);
      const fetchedDoc = await fetched.json();
      assert.equal(fetchedDoc.name, docName);
      assert.deepEqual(fetchedDoc.fields, createdDoc.fields);

      const missing = await fetch(`${loopback}/v1/projects/demo-agentdm/databases/(default)/documents/clients/missing`);
      assert.equal(missing.status, 404);
      const missingBody = await missing.json();
      assert.equal(missingBody.error.code, 404);
      assert.equal(missingBody.error.status, 'NOT_FOUND');

      const listed = await fetch(`${loopback}/v1/projects/demo-agentdm/databases/(default)/documents/clients?pageSize=300`);
      assert.equal(listed.status, 200);
      const listedBody = await listed.json();
      assert.equal(listedBody.documents.length, 1);
      assert.equal(listedBody.documents[0].name, docName);

      const queried = await fetch(`${loopback}/v1/projects/demo-agentdm/databases/(default)/documents:runQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'clients' }],
            where: {
              fieldFilter: { field: { fieldPath: 'name' }, op: 'EQUAL', value: { stringValue: 'AgentDM' } },
            },
            limit: 10,
          },
        }),
      });
      assert.equal(queried.status, 200);
      const queriedBody = await queried.json();
      assert.equal(queriedBody.length, 1);
      assert.equal(queriedBody[0].document.name, docName);
      assert.equal(queriedBody[0].document.fields.name.stringValue, 'AgentDM');

      // updateMask + updateTime precondition.
      const updated = await fetch(
        `${docUrl}?updateMask.fieldPaths=token_hash&currentDocument.updateTime=${encodeURIComponent(createdDoc.updateTime)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: { token_hash: { stringValue: 'rotated-hash' } } }),
        },
      );
      assert.equal(updated.status, 200);
      const updatedDoc = await updated.json();
      assert.equal(updatedDoc.fields.token_hash.stringValue, 'rotated-hash');
      assert.equal(updatedDoc.fields.name.stringValue, 'AgentDM');
      const stale = await fetch(
        `${docUrl}?updateMask.fieldPaths=token_hash&currentDocument.updateTime=${encodeURIComponent(createdDoc.updateTime)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: { token_hash: { stringValue: 'stale' } } }),
        },
      );
      assert.equal(stale.status, 409);
      const staleBody = await stale.json();
      assert.equal(staleBody.error.status, 'FAILED_PRECONDITION');

      const badJson = await fetch(`${loopback}/v1/projects/demo-agentdm/databases/(default)/documents:runQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      });
      assert.equal(badJson.status, 400);
      assert.equal((await badJson.json()).error.status, 'INVALID_ARGUMENT');

      const unknown = await fetch(`${loopback}/v1/unknown/endpoint`);
      assert.equal(unknown.status, 404);
      assert.equal((await unknown.json()).error.status, 'NOT_FOUND');

      // Loopback-only: Caddy's public listener must not expose /v1.
      const publicRoutes = await caddy.getRoutes();
      const publicProxy = publicRoutes.find((r) => r['@id'] === 'zlambda-public');
      assert.equal(Array.isArray(publicProxy.match[0].path), true);
      assert.equal(publicProxy.match[0].path.includes('/db/*'), true);
      assert.equal(publicProxy.match[0].path.includes('/v1/*'), false);
      const publicAttempt = await rawRequest(publicPort, {
        path: '/v1/projects/demo-agentdm/databases/(default)/documents/clients/601236342',
      });
      assert.equal(publicAttempt.body.includes('AgentDM'), false);
      assert.equal(publicAttempt.body.includes('"fields"'), false);

      const deletedDoc = await fetch(docUrl, { method: 'DELETE' });
      assert.equal(deletedDoc.status, 200);
      assert.equal((await fetch(docUrl)).status, 404);

      // Collection allowlist: only AgentDM root collections are reachable; auth/provider collections are 403.
      const compatBase = `${loopback}/v1/projects/demo-agentdm/databases/(default)/documents`;
      for (const deniedPath of [
        `/${encodeURIComponent('zlambda_auth_users')}/${encodeURIComponent(E2E_USER_EMAIL)}`,
        '/zlambda_auth_sessions/abc',
        '/zlambda_databases/app',
        '/zdb_e2e__notes/abc',
        '/other/x',
      ]) {
        const res = await fetch(`${compatBase}${deniedPath}`);
        assert.equal(res.status, 403, `expected 403 GET ${deniedPath}`);
        const body = await res.json();
        assert.equal(body.error.code, 403);
        assert.equal(body.error.status, 'PERMISSION_DENIED');
      }
      for (const deniedPath of [
        `/zlambda_auth_users/${encodeURIComponent(E2E_USER_EMAIL)}`,
        '/zlambda_auth_sessions/abc',
        '/zlambda_databases/app',
        '/zdb_e2e__notes/abc',
      ]) {
        const patchRes = await fetch(`${compatBase}${deniedPath}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: { hacked: { booleanValue: true } } }),
        });
        assert.equal(patchRes.status, 403, `expected 403 PATCH ${deniedPath}`);
        assert.equal((await patchRes.json()).error.status, 'PERMISSION_DENIED');
        const deleteRes = await fetch(`${compatBase}${deniedPath}`, { method: 'DELETE' });
        assert.equal(deleteRes.status, 403, `expected 403 DELETE ${deniedPath}`);
        assert.equal((await deleteRes.json()).error.status, 'PERMISSION_DENIED');
      }
      for (const deniedCollection of ['zlambda_auth_users', 'zlambda_auth_sessions', 'zlambda_databases', 'zdb_e2e__notes', 'agents_extra']) {
        const listRes = await fetch(`${compatBase}/${deniedCollection}`);
        assert.equal(listRes.status, 403, `expected 403 list ${deniedCollection}`);
        assert.equal((await listRes.json()).error.status, 'PERMISSION_DENIED');
        const queryRes = await fetch(`${loopback}/v1/projects/demo-agentdm/databases/(default)/documents:runQuery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ structuredQuery: { from: [{ collectionId: deniedCollection }], limit: 5 } }),
        });
        assert.equal(queryRes.status, 403, `expected 403 runQuery ${deniedCollection}`);
        const queryBody = await queryRes.json();
        assert.equal(queryBody.error.code, 403);
        assert.equal(queryBody.error.status, 'PERMISSION_DENIED');
      }
      // Querying an allowed followed by a denied collection is rejected too.
      const mixedQuery = await fetch(`${loopback}/v1/projects/demo-agentdm/databases/(default)/documents:runQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: { from: [{ collectionId: 'clients' }, { collectionId: 'zlambda_auth_users' }] },
        }),
      });
      assert.equal(mixedQuery.status, 403);

      // Nested/extra path segments and encoded slashes are rejected.
      for (const badPath of [
        '/clients/601236342/sub/extra',
        '/clients/a%2Fb',
        '/clients%2Fsub',
        '/',
      ]) {
        const res = await fetch(`${compatBase}${badPath}`);
        assert.ok(res.status === 400 || res.status === 403, `expected 4xx for ${badPath}, got ${res.status}`);
        const body = await res.json();
        assert.ok(body.error && typeof body.error.status === 'string');
      }
      const stillAuthed = await adminJson('/_admin/health');
      assert.equal(stillAuthed.status, 200);
    }

    // Secrets, passwords, session tokens and OAuth tokens must not appear in logs.
    const allLogs = logLines.join('\n');
    assert.equal(allLogs.includes(config.oauthSecret), false);
    assert.equal(allLogs.includes(E2E_USER_PASSWORD), false);
    for (const token of sessionTokenRing) {
      assert.equal(allLogs.includes(token), false);
    }
    for (const token of accessTokenRing) {
      assert.equal(allLogs.includes(token), false);
    }
  },
);
