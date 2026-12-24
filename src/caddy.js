import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function buildInitialConfig(config) {
  return {
    admin: {
      listen: `127.0.0.1:${config.caddyAdminPort}`,
      config: { persist: false },
    },
    logging: {
      logs: {
        default: { level: 'WARN' },
      },
    },
    apps: {
      http: {
        servers: {
          zlambda: {
            listen: [`:${config.port}`],
            automatic_https: { disable: true },
            routes: [],
          },
        },
      },
    },
  };
}

export async function writeInitialConfig(config) {
  await mkdir(config.stateDir, { recursive: true });
  const configPath = path.join(config.stateDir, 'caddy.json');
  await writeFile(configPath, `${JSON.stringify(buildInitialConfig(config), null, 2)}\n`, 'utf8');
  return configPath;
}

export async function spawnCaddy({ config, configPath, logger = console }) {
  const dataDir = path.join(config.stateDir, 'caddy-data');
  const configDir = path.join(config.stateDir, 'caddy-config');
  const homeDir = path.join(config.stateDir, 'caddy-home');
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(homeDir, { recursive: true }),
  ]);

  const child = spawn(config.caddyBin, ['run', '--config', configPath], {
    env: {
      ...process.env,
      XDG_DATA_HOME: dataDir,
      XDG_CONFIG_HOME: configDir,
      HOME: homeDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const pipeLines = (stream, write) => {
    if (!stream) return;
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        write(line);
      }
      if (buffer.length > 8192) {
        write(buffer);
        buffer = '';
      }
    });
    stream.on('end', () => {
      if (buffer.length > 0) {
        write(buffer.replace(/\r$/, ''));
        buffer = '';
      }
    });
  };

  pipeLines(child.stdout, (line) => logger.log?.(`[caddy] ${line}`));
  pipeLines(child.stderr, (line) => (logger.error || logger.log)?.call(logger, `[caddy] ${line}`));

  child.on('error', (err) => {
    (logger.error || logger.log)?.call(logger, `[caddy] process error: ${err.message}`);
  });

  return child;
}

function waitForClose(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off('close', onClose);
      resolve(false);
    }, timeoutMs);
    child.once('close', onClose);
  });
}

export async function stopCaddy(child, { timeoutMs = 5000, logger = console } = {}) {
  if (!child) return;
  try {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const graceful = waitForClose(child, timeoutMs);
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
    const exited = await graceful;
    if (exited) return;
    logger.warn?.(`[caddy] did not exit within ${timeoutMs}ms; sending SIGKILL`);
    const forced = waitForClose(child, 2000);
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
    await forced;
  } catch (err) {
    logger.warn?.(`[caddy] error while stopping: ${err.message}`);
  }
}

export function serviceRouteId(route) {
  return `zlambda-svc-${route.slice(1)}`;
}

export function buildServiceRoute(route, port, upstreamHost = '127.0.0.1') {
  return {
    '@id': serviceRouteId(route),
    match: [{ path: [route, `${route}/*`] }],
    handle: [
      { handler: 'rewrite', strip_path_prefix: route },
      {
        handler: 'reverse_proxy',
        upstreams: [{ dial: `${upstreamHost}:${port}` }],
        headers: {
          request: {
            set: {
              'X-Forwarded-Prefix': [route],
            },
          },
        },
      },
    ],
    terminal: true,
  };
}

const ROUTES_API = '/config/apps/http/servers/zlambda/routes';

export class CaddyClient {
  constructor({ baseUrl, adminSecret, controlPort = 9000 }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.adminSecret = adminSecret;
    this.controlPort = controlPort;
  }

  async request(method, apiPath, body, { allowNotFound = false, timeoutMs = 5000 } = {}) {
    // Node's fetch sends `sec-fetch-mode: cors`; Caddy's admin API then requires
    // an Origin matching its listen address (otherwise it answers 403).
    const headers = { Origin: this.baseUrl };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetch(`${this.baseUrl}${apiPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`Caddy admin ${method} ${apiPath} request failed: ${err?.message || err}`);
    }
    const text = await res.text();
    if (allowNotFound && res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Caddy admin ${method} ${apiPath} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    return text;
  }

  async waitReady(timeoutMs = 15000, intervalMs = 100) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        await this.request('GET', '/config/', undefined, { timeoutMs: Math.max(1, Math.min(2000, remaining)) });
        return;
      } catch (err) {
        lastError = err;
      }
      const left = deadline - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(intervalMs, left));
    }
    throw new Error(`Caddy admin API not ready after ${timeoutMs}ms: ${lastError?.message || 'unknown error'}`);
  }

  _authGuardRoute() {
    return {
      '@id': 'zlambda-admin-auth',
      match: [
        {
          path: ['/_admin', '/_admin/*'],
          not: [{ header: { Authorization: [`Bearer ${this.adminSecret}`] } }],
        },
      ],
      handle: [
        {
          handler: 'static_response',
          status_code: 401,
          headers: {
            'WWW-Authenticate': ['Bearer'],
            'Content-Type': ['application/json'],
          },
          body: '{"error":"unauthorized"}\n',
        },
      ],
      terminal: true,
    };
  }

  _adminProxyRoute() {
    return {
      '@id': 'zlambda-admin',
      match: [{ path: ['/_admin', '/_admin/*'] }],
      handle: [
        {
          handler: 'reverse_proxy',
          upstreams: [{ dial: `127.0.0.1:${this.controlPort}` }],
        },
      ],
      terminal: true,
    };
  }

  _publicProxyRoute() {
    return {
      '@id': 'zlambda-public',
      match: [{ path: ['/', '/ui', '/ui/*', '/mcp', '/oauth/*', '/.well-known/*'] }],
      handle: [
        {
          handler: 'reverse_proxy',
          upstreams: [{ dial: `127.0.0.1:${this.controlPort}` }],
        },
      ],
      terminal: true,
    };
  }

  async ensureControlRoutes() {
    const existing = await this.getRoutes();
    const controlIds = new Set(['zlambda-admin-auth', 'zlambda-admin', 'zlambda-public']);
    const list = Array.isArray(existing) ? existing : [];
    const others = list.filter((r) => !(r && typeof r === 'object' && controlIds.has(r['@id'])));
    // One atomic PATCH replaces the whole route array in a single config load:
    // no window where the admin guard or proxy routes are missing.
    await this.setRoutes([
      this._authGuardRoute(),
      this._adminProxyRoute(),
      this._publicProxyRoute(),
      ...others,
    ]);
  }

  async setRoutes(routes) {
    if (!Array.isArray(routes)) throw new Error('Caddy routes must be an array');
    await this.request('PATCH', ROUTES_API, routes);
  }

  async upsertServiceRoute(routeConfig) {
    const existing = await this.getRoutes();
    const list = Array.isArray(existing) ? existing : [];
    const id = routeConfig?.['@id'];
    const next = list.filter((r) => !(r && typeof r === 'object' && r['@id'] === id));
    next.push(routeConfig);
    await this.setRoutes(next);
  }

  async addServiceRoute(routeConfig) {
    await this.request('POST', ROUTES_API, routeConfig);
  }

  async removeRoute(id) {
    await this.request('DELETE', `/id/${encodeURIComponent(id)}`, undefined, { allowNotFound: true });
  }

  async getRoutes() {
    const text = await this.request('GET', ROUTES_API);
    if (!text) return [];
    return JSON.parse(text);
  }
}
