import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig, ROOT_DIR } from '../src/config.js';

const OAUTH_SECRET = 'test-oauth-secret-1234567890';
const SERVICE_ACCOUNT = JSON.stringify({
  type: 'service_account',
  project_id: 'zlambda-test',
  client_email: 'zlambda-firestore@zlambda-test.iam.gserviceaccount.com',
  private_key: 'test-placeholder-private-key',
});
const SERVICE_ACCOUNT_B64 = Buffer.from(SERVICE_ACCOUNT, 'utf8').toString('base64');

const fileEnv = (overrides = {}) => ({
  STATE_BACKEND: 'file',
  OAUTH_SECRET,
  FIREBASE_PROJECT_ID: 'zlambda-test',
  FIREBASE_SERVICE_ACCOUNT_JSON: SERVICE_ACCOUNT,
  ...overrides,
});

test('loadConfig returns documented defaults for file backend', () => {
  const config = loadConfig(fileEnv());
  assert.equal(config.rootDir, ROOT_DIR);
  assert.equal(config.rootDir, path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'));
  assert.equal(config.port, 10000);
  assert.equal(config.controlHost, '127.0.0.1');
  assert.equal(config.controlPort, 9000);
  assert.equal(config.caddyAdminHost, '127.0.0.1');
  assert.equal(config.caddyAdminPort, 2019);
  assert.equal(config.caddyAdminUrl, 'http://127.0.0.1:2019');
  assert.equal(config.oauthSecret, OAUTH_SECRET);
  assert.equal(config.bootstrapEmail, '');
  assert.equal(config.bootstrapPassword, '');
  assert.equal(config.sessionCookieName, 'zsession');
  assert.equal(config.sessionTtlMs, 7 * 24 * 60 * 60 * 1000);
  assert.equal(config.dbCacheTtlMs, 15000);
  assert.equal(config.dbCacheMaxEntries, 500);
  assert.equal(config.firebaseProjectId, 'zlambda-test');
  assert.equal(config.firebaseServiceAccountJson, SERVICE_ACCOUNT);
  assert.equal(config.firestoreDatabaseId, '(default)');
  assert.equal('databaseUrl' in config, false);
  assert.equal('adminSecret' in config, false);
  assert.equal(config.publicUrl, 'http://127.0.0.1:10000');
  assert.equal(config.githubToken, '');
  assert.equal(config.gistId, '');
  assert.equal(config.gistFilename, 'zlambda-state.json');
  assert.equal(config.stateBackend, 'file');
  assert.equal(config.stateFile, '/tmp/zlambda/state.json');
  assert.equal(config.servicesDir, '/tmp/services');
  assert.equal(config.stateDir, '/tmp/zlambda');
  assert.equal(config.publicDir, path.join(ROOT_DIR, 'public'));
  assert.equal(config.caddyBin, path.join(ROOT_DIR, 'bin', 'caddy'));
  assert.equal(config.egetBin, path.join(ROOT_DIR, 'bin', 'eget'));
  assert.equal(config.portStart, 3001);
  assert.equal(config.portEnd, 3999);
  assert.equal(config.maxServices, 8);
  assert.equal(config.healthTimeoutMs, 30000);
  assert.equal(config.healthIntervalMs, 250);
  assert.equal(config.stopGraceMs, 5000);
  assert.equal(config.downloadTimeoutMs, 180000);
  assert.equal(config.caddyReadyTimeoutMs, 15000);
  assert.equal(config.restartBaseDelayMs, 500);
  assert.equal(config.restartMaxDelayMs, 30000);
});

test('loadConfig requires FIREBASE_PROJECT_ID and FIREBASE_SERVICE_ACCOUNT_JSON', () => {
  const noProject = fileEnv();
  delete noProject.FIREBASE_PROJECT_ID;
  assert.throws(() => loadConfig(noProject), /FIREBASE_PROJECT_ID/);
  assert.throws(() => loadConfig(fileEnv({ FIREBASE_PROJECT_ID: '   ' })), /FIREBASE_PROJECT_ID/);
  assert.throws(() => loadConfig(fileEnv({ FIREBASE_PROJECT_ID: null })), /FIREBASE_PROJECT_ID/);

  const noSa = fileEnv();
  delete noSa.FIREBASE_SERVICE_ACCOUNT_JSON;
  assert.throws(() => loadConfig(noSa), /FIREBASE_SERVICE_ACCOUNT_JSON/);
  assert.throws(() => loadConfig(fileEnv({ FIREBASE_SERVICE_ACCOUNT_JSON: '  ' })), /FIREBASE_SERVICE_ACCOUNT_JSON/);

  for (const bad of [
    'not-json-or-base64',
    '{}',
    '[]',
    JSON.stringify({ project_id: 'p', client_email: 'a@b.c' }),
    JSON.stringify({ project_id: 'p', private_key: 'super-secret-key-value' }),
    JSON.stringify({ client_email: 'a@b.c', private_key: 'super-secret-key-value' }),
    Buffer.from('{"bad":true}', 'utf8').toString('base64'),
  ]) {
    let caught = null;
    try {
      loadConfig(fileEnv({ FIREBASE_SERVICE_ACCOUNT_JSON: bad }));
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, bad.slice(0, 40));
    assert.match(caught.message, /FIREBASE_SERVICE_ACCOUNT_JSON/);
    assert.equal(caught.message.includes('super-secret-key-value'), false);
  }

  const b64 = loadConfig(fileEnv({ FIREBASE_SERVICE_ACCOUNT_JSON: SERVICE_ACCOUNT_B64 }));
  assert.equal(b64.firebaseServiceAccountJson, SERVICE_ACCOUNT_B64);
});

test('loadConfig parses FIRESTORE_DATABASE_ID', () => {
  assert.equal(loadConfig(fileEnv()).firestoreDatabaseId, '(default)');
  assert.equal(loadConfig(fileEnv({ FIRESTORE_DATABASE_ID: '   ' })).firestoreDatabaseId, '(default)');
  assert.equal(loadConfig(fileEnv({ FIRESTORE_DATABASE_ID: ' custom-db ' })).firestoreDatabaseId, 'custom-db');
});

test('loadConfig requires OAUTH_SECRET with at least 16 characters', () => {
  const base = fileEnv();
  delete base.OAUTH_SECRET;
  assert.throws(
    () => loadConfig(base),
    /OAUTH_SECRET is required and must be at least 16 characters long/,
  );
  for (const bad of ['', 'short', 'x'.repeat(15), null, 12345]) {
    assert.throws(
      () => loadConfig(fileEnv({ OAUTH_SECRET: bad })),
      /OAUTH_SECRET is required and must be at least 16 characters long/,
      `OAUTH_SECRET=${JSON.stringify(bad)}`,
    );
  }
  assert.doesNotThrow(() => loadConfig(fileEnv({ OAUTH_SECRET: 'x'.repeat(16) })));
  assert.equal(loadConfig(fileEnv({ OAUTH_SECRET: 'x'.repeat(16) })).oauthSecret, 'x'.repeat(16));
});

test('loadConfig validates BOOTSTRAP_EMAIL and BOOTSTRAP_PASSWORD pairs', () => {
  const none = loadConfig(fileEnv());
  assert.equal(none.bootstrapEmail, '');
  assert.equal(none.bootstrapPassword, '');

  const both = loadConfig(fileEnv({
    BOOTSTRAP_EMAIL: '  Admin@Example.com  ',
    BOOTSTRAP_PASSWORD: 'change-me-now',
  }));
  assert.equal(both.bootstrapEmail, 'Admin@Example.com');
  assert.equal(both.bootstrapPassword, 'change-me-now');

  for (const env of [
    { BOOTSTRAP_EMAIL: 'admin@example.com' },
    { BOOTSTRAP_PASSWORD: 'change-me-now' },
    { BOOTSTRAP_EMAIL: 'admin@example.com', BOOTSTRAP_PASSWORD: '' },
    { BOOTSTRAP_EMAIL: '   ', BOOTSTRAP_PASSWORD: 'change-me-now' },
  ]) {
    assert.throws(
      () => loadConfig(fileEnv(env)),
      /BOOTSTRAP_EMAIL and BOOTSTRAP_PASSWORD must be set together/,
      JSON.stringify(env),
    );
  }

  for (const email of ['not-an-email', 'a@b', 'a b@example.com', `${'a'.repeat(250)}@example.com`]) {
    assert.throws(
      () => loadConfig(fileEnv({ BOOTSTRAP_EMAIL: email, BOOTSTRAP_PASSWORD: 'change-me-now' })),
      /Invalid BOOTSTRAP_EMAIL/,
      email,
    );
  }
  for (const password of ['short', 'x'.repeat(257)]) {
    assert.throws(
      () => loadConfig(fileEnv({ BOOTSTRAP_EMAIL: 'admin@example.com', BOOTSTRAP_PASSWORD: password })),
      /Invalid BOOTSTRAP_PASSWORD/,
      `password length ${password.length}`,
    );
  }
  assert.doesNotThrow(() => loadConfig(fileEnv({
    BOOTSTRAP_EMAIL: 'admin@example.com',
    BOOTSTRAP_PASSWORD: 'x'.repeat(8),
  })));
  assert.doesNotThrow(() => loadConfig(fileEnv({
    BOOTSTRAP_EMAIL: 'admin@example.com',
    BOOTSTRAP_PASSWORD: 'x'.repeat(256),
  })));
});

test('loadConfig parses SESSION_TTL_MS', () => {
  assert.equal(loadConfig(fileEnv({ SESSION_TTL_MS: '3600000' })).sessionTtlMs, 3600000);
  for (const bad of ['abc', '0', '-5', '1.5', '']) {
    assert.throws(() => loadConfig(fileEnv({ SESSION_TTL_MS: bad })), /Invalid SESSION_TTL_MS/);
  }
});

test('loadConfig parses DB cache settings', () => {
  assert.equal(loadConfig(fileEnv()).dbCacheTtlMs, 15000);
  assert.equal(loadConfig(fileEnv()).dbCacheMaxEntries, 500);
  assert.equal(loadConfig(fileEnv({ DB_CACHE_TTL_MS: '0' })).dbCacheTtlMs, 0);
  assert.equal(loadConfig(fileEnv({ DB_CACHE_TTL_MS: '3600000' })).dbCacheTtlMs, 3600000);
  assert.equal(loadConfig(fileEnv({ DB_CACHE_MAX_ENTRIES: '1' })).dbCacheMaxEntries, 1);
  assert.equal(loadConfig(fileEnv({ DB_CACHE_MAX_ENTRIES: '10000' })).dbCacheMaxEntries, 10000);
  for (const bad of ['-1', 'abc', '1.5', '', ' ', '3600001', '1e3']) {
    assert.throws(() => loadConfig(fileEnv({ DB_CACHE_TTL_MS: bad })), /Invalid DB_CACHE_TTL_MS/, JSON.stringify(bad));
  }
  for (const bad of ['0', '-1', 'abc', '1.5', '', ' ', '10001', '1e3']) {
    assert.throws(() => loadConfig(fileEnv({ DB_CACHE_MAX_ENTRIES: bad })), /Invalid DB_CACHE_MAX_ENTRIES/, JSON.stringify(bad));
  }
});

test('loadConfig defaults to gist backend and requires GITHUB_TOKEN there', () => {
  const firebaseEnv = { FIREBASE_PROJECT_ID: 'zlambda-test', FIREBASE_SERVICE_ACCOUNT_JSON: SERVICE_ACCOUNT };
  assert.throws(() => loadConfig({ OAUTH_SECRET, ...firebaseEnv }), /GITHUB_TOKEN/);
  assert.throws(() => loadConfig({ OAUTH_SECRET, STATE_BACKEND: 'gist', ...firebaseEnv }), /GITHUB_TOKEN/);
  const config = loadConfig({ OAUTH_SECRET, GITHUB_TOKEN: 'ghp_example', ...firebaseEnv });
  assert.equal(config.stateBackend, 'gist');
  assert.equal(config.githubToken, 'ghp_example');
  assert.equal(
    loadConfig({ ...fileEnv(), STATE_BACKEND: 'gist', GITHUB_TOKEN: 'tok', GIST_ID: 'abc123', GIST_FILENAME: 'x.json' }).gistId,
    'abc123',
  );
  assert.equal(
    loadConfig({ ...fileEnv(), STATE_BACKEND: 'gist', GITHUB_TOKEN: 'tok', GIST_FILENAME: 'x.json' }).gistFilename,
    'x.json',
  );
  assert.throws(() => loadConfig(fileEnv({ STATE_BACKEND: 'mongo' })), /STATE_BACKEND/);
});

test('loadConfig resolves publicUrl precedence and strips trailing slashes', () => {
  assert.equal(
    loadConfig(fileEnv({ RENDER_EXTERNAL_URL: 'https://zlambda.onrender.com/' })).publicUrl,
    'https://zlambda.onrender.com',
  );
  assert.equal(
    loadConfig(fileEnv({
      RENDER_EXTERNAL_URL: 'https://zlambda.onrender.com/',
      PUBLIC_URL: 'https://example.com/app///',
    })).publicUrl,
    'https://example.com/app',
  );
  assert.equal(
    loadConfig(fileEnv({ PORT: '8080' })).publicUrl,
    'http://127.0.0.1:8080',
  );
  for (const bad of ['not a url', 'ftp://example.com', 'javascript:alert(1)', 'http://', '//example.com']) {
    assert.throws(() => loadConfig(fileEnv({ PUBLIC_URL: bad })), /PUBLIC_URL/, `PUBLIC_URL=${bad}`);
  }
});

test('loadConfig validates numeric environment values strictly', () => {
  for (const key of ['PORT', 'CONTROL_PORT', 'CADDY_ADMIN_PORT', 'PORT_START', 'PORT_END', 'MAX_SERVICES', 'HEALTH_TIMEOUT_MS']) {
    for (const value of ['abc', '12abc', '12.5', '-1', '0', '', ' ', '+10', '1e3']) {
      assert.throws(
        () => loadConfig(fileEnv({ [key]: value })),
        (err) => /Invalid/.test(err.message),
        `${key}=${JSON.stringify(value)} should be rejected`,
      );
    }
  }
  assert.throws(() => loadConfig(fileEnv({ PORT: '65536' })), /PORT/);
  assert.throws(() => loadConfig(fileEnv({ PORT: '70000' })), /PORT/);
  assert.throws(() => loadConfig(fileEnv({ CONTROL_PORT: '70000' })), /CONTROL_PORT/);
  assert.throws(() => loadConfig(fileEnv({ MAX_SERVICES: '0' })), /MAX_SERVICES/);
  assert.throws(() => loadConfig(fileEnv({ PORT_START: '4000', PORT_END: '4000' })), /PORT_START/);
  assert.throws(() => loadConfig(fileEnv({ PORT_START: '5000', PORT_END: '4000' })), /PORT_START/);
  assert.throws(() => loadConfig(fileEnv({ PORT_END: '70000' })), /PORT_END/);
});

test('loadConfig accepts valid numeric overrides', () => {
  const config = loadConfig(fileEnv({
    PORT: '8080',
    CONTROL_PORT: '9100',
    CADDY_ADMIN_PORT: '2020',
    PORT_START: '3100',
    PORT_END: '3200',
    MAX_SERVICES: '3',
    HEALTH_TIMEOUT_MS: '5000',
    HEALTH_INTERVAL_MS: '50',
    STOP_GRACE_MS: '100',
    DOWNLOAD_TIMEOUT_MS: '9000',
    CADDY_READY_TIMEOUT_MS: '3000',
    RESTART_BASE_DELAY_MS: '100',
    RESTART_MAX_DELAY_MS: '1000',
    STATE_DIR: '/tmp/zlambda-state',
    SERVICES_DIR: '/tmp/zlambda-services',
    GITHUB_TOKEN: 'token',
  }));
  assert.equal(config.port, 8080);
  assert.equal(config.controlPort, 9100);
  assert.equal(config.caddyAdminPort, 2020);
  assert.equal(config.caddyAdminUrl, 'http://127.0.0.1:2020');
  assert.equal(config.portStart, 3100);
  assert.equal(config.portEnd, 3200);
  assert.equal(config.maxServices, 3);
  assert.equal(config.healthTimeoutMs, 5000);
  assert.equal(config.healthIntervalMs, 50);
  assert.equal(config.stopGraceMs, 100);
  assert.equal(config.downloadTimeoutMs, 9000);
  assert.equal(config.caddyReadyTimeoutMs, 3000);
  assert.equal(config.restartBaseDelayMs, 100);
  assert.equal(config.restartMaxDelayMs, 1000);
  assert.equal(config.stateDir, '/tmp/zlambda-state');
  assert.equal(config.stateFile, '/tmp/zlambda-state/state.json');
  assert.equal(config.servicesDir, '/tmp/zlambda-services');
  assert.equal(config.githubToken, 'token');
});

test('loadConfig resolves relative binary paths against ROOT_DIR and keeps absolute paths', () => {
  const rel = loadConfig(fileEnv({ CADDY_BIN: 'bin/custom-caddy', EGET_BIN: 'tools/eget' }));
  assert.equal(rel.caddyBin, path.join(ROOT_DIR, 'bin', 'custom-caddy'));
  assert.equal(rel.egetBin, path.join(ROOT_DIR, 'tools', 'eget'));
  const abs = loadConfig(fileEnv({ CADDY_BIN: '/usr/local/bin/caddy', EGET_BIN: '/opt/eget' }));
  assert.equal(abs.caddyBin, '/usr/local/bin/caddy');
  assert.equal(abs.egetBin, '/opt/eget');
});

test('loadConfig honors STATE_FILE override', () => {
  const config = loadConfig(fileEnv({ STATE_FILE: '/var/lib/zlambda/state.json' }));
  assert.equal(config.stateFile, '/var/lib/zlambda/state.json');
});
