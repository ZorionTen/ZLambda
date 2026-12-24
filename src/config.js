import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULT_STATE_DIR = '/tmp/zlambda';
const DEFAULT_SERVICES_DIR = '/tmp/services';

function parsePositiveInt(name, raw, defaultValue, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined) return defaultValue;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < min || raw > max) {
      throw new Error(`Invalid ${name}: ${raw} (expected an integer between ${min} and ${max})`);
    }
    return raw;
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${name}: ${JSON.stringify(raw)} (expected a positive integer)`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${name}: ${JSON.stringify(raw)} (expected a positive integer)`);
  }
  if (value < min || value > max) {
    throw new Error(`Invalid ${name}: ${value} (expected a value between ${min} and ${max})`);
  }
  return value;
}

function parsePublicUrl(raw) {
  const trimmed = String(raw).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid PUBLIC_URL: ${JSON.stringify(raw)} (expected an http(s) URL)`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid PUBLIC_URL: ${JSON.stringify(raw)} (expected an http(s) URL)`);
  }
  return trimmed;
}

function resolveBinPath(raw, defaultPath) {
  const value = raw === undefined || raw === '' ? defaultPath : raw;
  return path.isAbsolute(value) ? value : path.resolve(ROOT_DIR, value);
}

export function loadConfig(env = process.env) {
  const port = parsePositiveInt('PORT', env.PORT, 10000, { min: 1, max: 65535 });
  const controlPort = parsePositiveInt('CONTROL_PORT', env.CONTROL_PORT, 9000, { min: 1, max: 65535 });
  const caddyAdminPort = parsePositiveInt('CADDY_ADMIN_PORT', env.CADDY_ADMIN_PORT, 2019, { min: 1, max: 65535 });
  const controlHost = '127.0.0.1';
  const caddyAdminHost = '127.0.0.1';

  const adminSecret = env.ADMIN_SECRET;
  if (typeof adminSecret !== 'string' || adminSecret.length < 16) {
    throw new Error('ADMIN_SECRET is required and must be at least 16 characters long');
  }
  // The secret is embedded in a Caddy header matcher (where '*' and '?' are wildcards)
  // and sent as an HTTP Bearer token. Restrict it to a safe, glob-free ASCII alphabet.
  if (!/^[A-Za-z0-9._~+/=-]{16,}$/.test(adminSecret)) {
    throw new Error('ADMIN_SECRET must be at least 16 characters and contain only letters, digits, and . _ ~ + / = - (no spaces, *, ?, or wildcards)');
  }

  const stateBackend = env.STATE_BACKEND === undefined || env.STATE_BACKEND === '' ? 'gist' : env.STATE_BACKEND;
  if (stateBackend !== 'gist' && stateBackend !== 'file') {
    throw new Error(`Invalid STATE_BACKEND: ${JSON.stringify(env.STATE_BACKEND)} (expected "gist" or "file")`);
  }

  const githubToken = typeof env.GITHUB_TOKEN === 'string' ? env.GITHUB_TOKEN : '';
  if (stateBackend === 'gist' && !githubToken) {
    throw new Error('GITHUB_TOKEN is required when STATE_BACKEND=gist (use STATE_BACKEND=file for local-only state)');
  }

  const gistId = typeof env.GIST_ID === 'string' ? env.GIST_ID.trim() : '';
  const gistFilename = typeof env.GIST_FILENAME === 'string' && env.GIST_FILENAME.trim() !== ''
    ? env.GIST_FILENAME.trim()
    : 'zlambda-state.json';

  const stateDir = typeof env.STATE_DIR === 'string' && env.STATE_DIR.trim() !== ''
    ? path.resolve(env.STATE_DIR)
    : DEFAULT_STATE_DIR;
  const servicesDir = typeof env.SERVICES_DIR === 'string' && env.SERVICES_DIR.trim() !== ''
    ? path.resolve(env.SERVICES_DIR)
    : DEFAULT_SERVICES_DIR;

  const stateFile = typeof env.STATE_FILE === 'string' && env.STATE_FILE.trim() !== ''
    ? path.resolve(env.STATE_FILE)
    : path.join(stateDir, 'state.json');

  const portStart = parsePositiveInt('PORT_START', env.PORT_START, 3001, { min: 1, max: 65535 });
  const portEnd = parsePositiveInt('PORT_END', env.PORT_END, 3999, { min: 1, max: 65535 });
  if (portStart >= portEnd) {
    throw new Error(`Invalid port range: PORT_START (${portStart}) must be less than PORT_END (${portEnd})`);
  }

  const maxServices = parsePositiveInt('MAX_SERVICES', env.MAX_SERVICES, 8, { min: 1, max: 1000 });
  const healthTimeoutMs = parsePositiveInt('HEALTH_TIMEOUT_MS', env.HEALTH_TIMEOUT_MS, 30000);
  const healthIntervalMs = parsePositiveInt('HEALTH_INTERVAL_MS', env.HEALTH_INTERVAL_MS, 250);
  const stopGraceMs = parsePositiveInt('STOP_GRACE_MS', env.STOP_GRACE_MS, 5000);
  const downloadTimeoutMs = parsePositiveInt('DOWNLOAD_TIMEOUT_MS', env.DOWNLOAD_TIMEOUT_MS, 180000);
  const caddyReadyTimeoutMs = parsePositiveInt('CADDY_READY_TIMEOUT_MS', env.CADDY_READY_TIMEOUT_MS, 15000);
  const restartBaseDelayMs = parsePositiveInt('RESTART_BASE_DELAY_MS', env.RESTART_BASE_DELAY_MS, 500);
  const restartMaxDelayMs = parsePositiveInt('RESTART_MAX_DELAY_MS', env.RESTART_MAX_DELAY_MS, 30000);

  const caddyBin = resolveBinPath(env.CADDY_BIN, path.join(ROOT_DIR, 'bin', 'caddy'));
  const egetBin = resolveBinPath(env.EGET_BIN, path.join(ROOT_DIR, 'bin', 'eget'));

  const publicUrl = parsePublicUrl(env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${port}`);

  const oauthSecret = typeof env.OAUTH_SECRET === 'string' && env.OAUTH_SECRET !== ''
    ? env.OAUTH_SECRET
    : crypto.createHmac('sha256', adminSecret).update('zlambda-oauth-v1').digest('base64url');

  return {
    rootDir: ROOT_DIR,
    port,
    controlHost,
    controlPort,
    caddyAdminHost,
    caddyAdminPort,
    caddyAdminUrl: `http://${caddyAdminHost}:${caddyAdminPort}`,
    adminSecret,
    publicUrl,
    oauthSecret,
    githubToken,
    gistId,
    gistFilename,
    stateBackend,
    stateFile,
    caddyBin,
    egetBin,
    servicesDir,
    stateDir,
    publicDir: path.join(ROOT_DIR, 'public'),
    portStart,
    portEnd,
    maxServices,
    healthTimeoutMs,
    healthIntervalMs,
    stopGraceMs,
    downloadTimeoutMs,
    caddyReadyTimeoutMs,
    restartBaseDelayMs,
    restartMaxDelayMs,
  };
}
