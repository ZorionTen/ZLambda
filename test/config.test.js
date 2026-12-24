import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { loadConfig, ROOT_DIR } from '../src/config.js';

const SECRET = 'test-admin-secret-1234567890';
const fileEnv = (overrides = {}) => ({
  STATE_BACKEND: 'file',
  ADMIN_SECRET: SECRET,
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
  assert.equal(config.adminSecret, SECRET);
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
  assert.equal(typeof config.oauthSecret, 'string');
  assert.ok(config.oauthSecret.length > 20);
});

test('loadConfig derives oauthSecret deterministically from adminSecret', () => {
  const expected = crypto.createHmac('sha256', SECRET).update('zlambda-oauth-v1').digest('base64url');
  const a = loadConfig(fileEnv());
  const b = loadConfig(fileEnv());
  assert.equal(a.oauthSecret, expected);
  assert.equal(b.oauthSecret, expected);
  const other = loadConfig(fileEnv({ ADMIN_SECRET: 'another-admin-secret-0000' }));
  assert.notEqual(other.oauthSecret, expected);
  assert.equal(loadConfig(fileEnv({ OAUTH_SECRET: 'explicit-oauth-secret' })).oauthSecret, 'explicit-oauth-secret');
});

test('loadConfig requires a strong ADMIN_SECRET', () => {
  assert.throws(() => loadConfig({ STATE_BACKEND: 'file' }), /ADMIN_SECRET/);
  assert.throws(() => loadConfig({ STATE_BACKEND: 'file', ADMIN_SECRET: '' }), /ADMIN_SECRET/);
  assert.throws(() => loadConfig({ STATE_BACKEND: 'file', ADMIN_SECRET: 'short' }), /ADMIN_SECRET/);
  assert.throws(() => loadConfig({ STATE_BACKEND: 'file', ADMIN_SECRET: 'x'.repeat(15) }), /ADMIN_SECRET/);
  assert.doesNotThrow(() => loadConfig({ STATE_BACKEND: 'file', ADMIN_SECRET: 'x'.repeat(16) }));
  for (const bad of ['a'.repeat(15) + '*', 'a'.repeat(15) + '?', 'a'.repeat(15) + ' ', 'a'.repeat(15) + '\n', 'é'.repeat(16)]) {
    assert.throws(() => loadConfig({ STATE_BACKEND: 'file', ADMIN_SECRET: bad }), /ADMIN_SECRET/, JSON.stringify(bad));
  }
});

test('loadConfig defaults to gist backend and requires GITHUB_TOKEN there', () => {
  assert.throws(() => loadConfig({ ADMIN_SECRET: SECRET }), /GITHUB_TOKEN/);
  assert.throws(() => loadConfig({ ADMIN_SECRET: SECRET, STATE_BACKEND: 'gist' }), /GITHUB_TOKEN/);
  const config = loadConfig({ ADMIN_SECRET: SECRET, GITHUB_TOKEN: 'ghp_example' });
  assert.equal(config.stateBackend, 'gist');
  assert.equal(config.githubToken, 'ghp_example');
  assert.equal(loadConfig({ ...fileEnv(), STATE_BACKEND: 'gist', GITHUB_TOKEN: 'tok', GIST_ID: 'abc123', GIST_FILENAME: 'x.json' }).gistId, 'abc123');
  assert.equal(loadConfig({ ...fileEnv(), STATE_BACKEND: 'gist', GITHUB_TOKEN: 'tok', GIST_FILENAME: 'x.json' }).gistFilename, 'x.json');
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
