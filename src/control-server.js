import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { isPlainObject, normalizeRouteParam } from './validate.js';
import { OAuthService, OAuthError } from './oauth.js';
import { McpHandler } from './mcp.js';
import { createAuthService } from './auth.js';
import { DatabaseManager } from './database-manager.js';
import { FirestoreHttpError, createFirestoreClient } from './firestore.js';
import { DbTelemetry } from './db-telemetry.js';
import { FirestoreCompat, FirestoreCompatError } from './firestore-compat.js';

const CSP = "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const LIMIT_ADMIN_DEPLOY = 64 * 1024;
const LIMIT_AUTH = 16 * 1024;
const LIMIT_DCR = 16 * 1024;
const LIMIT_TOKEN = 16 * 1024;
const LIMIT_AUTHORIZE = 32 * 1024;
const LIMIT_MCP = 256 * 1024;
const LIMIT_DB = 512 * 1024;

const STATIC_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

class HttpError extends Error {
  constructor(statusCode, message, code) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.expose = true;
  }
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let total = 0;
    const chunks = [];

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > limitBytes) {
        finish(reject, new HttpError(413, 'Request body too large', 'payload_too_large'));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(resolve, Buffer.concat(chunks).toString('utf8'));
    const onError = () => finish(reject, new HttpError(400, 'Request body could not be read', 'bad_request'));
    const onAborted = () => finish(reject, new HttpError(400, 'Request aborted', 'bad_request'));

    if (req.readableEnded) {
      finish(resolve, '');
      return;
    }
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function parseForm(text) {
  const result = {};
  for (const [key, value] of new URLSearchParams(text)) {
    Object.defineProperty(result, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function parseCookies(req) {
  const out = Object.create(null);
  const header = req.headers.cookie;
  if (typeof header !== 'string' || header === '') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name === '') continue;
    let value = part.slice(idx + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep raw value
    }
    out[name] = value;
  }
  return out;
}

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function isSameOrigin(req, config) {
  const expected = originOf(config.publicUrl);
  if (!expected) return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== '') {
    return originOf(origin) === expected;
  }
  let hasEvidence = false;
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string' && secFetchSite !== '') {
    hasEvidence = true;
    const site = secFetchSite.trim().toLowerCase();
    if (site !== 'same-origin' && site !== 'none') return false;
  }
  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer !== '') {
    hasEvidence = true;
    if (originOf(referer) !== expected) return false;
  }
  // Fail closed: without Origin, Referer, or Sec-Fetch-Site there is no evidence
  // the request came from the same origin.
  return hasEvidence;
}

function isPublicPath(pathname) {
  return pathname === '/mcp' || pathname.startsWith('/oauth/') || pathname.startsWith('/.well-known/');
}

function staticMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case '.css':
      return 'text/css; charset=utf-8';
    case '.js':
      return 'text/javascript; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.html':
      return 'text/html; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

function sanitizeHeaderValue(value) {
  return String(value).replace(/[^\x20-\x7E]/g, '').replace(/["\\]/g, "'");
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim() !== '') return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

export function createControlServer({
  config,
  manager,
  auth,
  oauth,
  mcp,
  databases,
  firestore = null,
  firestoreCompat = null,
  telemetry = null,
  logger = console,
} = {}) {
  if (!config) throw new Error('createControlServer requires config');
  if (!manager) throw new Error('createControlServer requires manager');
  const authService = auth || createAuthService(config, { logger });
  const oauthService = oauth || new OAuthService({ config, logger });
  const mcpHandler = mcp || new McpHandler({ manager, logger });
  const telemetryService = databases?.telemetry || telemetry || new DbTelemetry({
    ttlMs: config.dbCacheTtlMs,
    maxEntries: config.dbCacheMaxEntries,
  });
  const databasesService = databases || new DatabaseManager({
    config,
    firestore: createFirestoreClient(config, {
      logger,
      onRequest: (event) => telemetryService.recordFirestore(event.kind),
    }),
    logger,
    telemetry: telemetryService,
  });
  let firestoreCompatService = firestoreCompat;
  if (!firestoreCompatService) {
    const firestoreClient = firestore
      || databasesService.firestore
      || createFirestoreClient(config, {
        logger,
        onRequest: (event) => telemetryService.recordFirestore(event.kind),
      });
    firestoreCompatService = new FirestoreCompat({ firestore: firestoreClient, logger });
  }
  const log = (msg) => (logger.log || logger.info)?.call(logger, msg);
  const logError = (msg) => (logger.error || logger.log)?.call(logger, msg);
  const resourceMetadataUrl = `${config.publicUrl}/.well-known/oauth-protected-resource`;
  const uiDir = path.join(config.publicDir, 'ui');
  const cookieName = config.sessionCookieName || 'zsession';
  const secureCookie = String(config.publicUrl).startsWith('https://') ? '; Secure' : '';

  function baseHeaders(extra = {}) {
    return {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      ...extra,
    };
  }

  function sendJson(res, status, body, { cacheControl = 'no-store', headers = {} } = {}) {
    const payload = JSON.stringify(body);
    const isHead = res.req?.method === 'HEAD';
    res.writeHead(
      status,
      baseHeaders({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': cacheControl,
        ...headers,
      }),
    );
    res.end(isHead ? undefined : payload);
    return status;
  }

  function sendEmpty(res, status, headers = {}) {
    res.writeHead(
      status,
      baseHeaders({
        'Content-Length': 0,
        'Cache-Control': 'no-store',
        ...headers,
      }),
    );
    res.end();
    return status;
  }

  function sendHtml(res, status, html, { cacheControl = 'no-store' } = {}) {
    const payload = Buffer.from(html, 'utf8');
    const isHead = res.req?.method === 'HEAD';
    res.writeHead(
      status,
      baseHeaders({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': payload.length,
        'Cache-Control': cacheControl,
        'Content-Security-Policy': CSP,
        'X-Frame-Options': 'DENY',
      }),
    );
    res.end(isHead ? undefined : payload);
    return status;
  }

  function sendRedirect(res, location, status = 302, extraHeaders = {}) {
    res.writeHead(
      status,
      baseHeaders({
        Location: location,
        'Cache-Control': 'no-store',
        'Content-Length': 0,
        ...extraHeaders,
      }),
    );
    res.end();
    return status;
  }

  function sendBytes(res, status, buffer, headers, headOnly) {
    res.writeHead(status, baseHeaders(headers));
    res.end(headOnly ? undefined : buffer);
    return status;
  }

  function sendNotFound(res) {
    return sendJson(res, 404, { error: 'not_found' });
  }

  function sendMethodNotAllowed(res, allow) {
    return sendJson(res, 405, { error: 'method_not_allowed' }, { headers: { Allow: allow } });
  }

  function sendOAuthError(res, err, extraHeaders = {}) {
    const body = { error: err.error };
    if (err.errorDescription) body.error_description = err.errorDescription;
    return sendJson(res, err.statusCode || 400, body, {
      headers: { ...(err.headers || {}), ...extraHeaders },
    });
  }

  /* ---------------- sessions ---------------- */

  function sessionTokenFromRequest(req) {
    const cookies = parseCookies(req);
    const token = cookies[cookieName];
    return typeof token === 'string' && token !== '' ? token : null;
  }

  function setSessionCookie(res, token, expiresAt) {
    const expMs = expiresAt instanceof Date ? expiresAt.getTime() : Number(expiresAt);
    const maxAge = Number.isFinite(expMs) ? Math.max(0, Math.floor((expMs - Date.now()) / 1000)) : 0;
    res.setHeader(
      'Set-Cookie',
      `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureCookie}`,
    );
  }

  function clearSessionCookie(res) {
    res.setHeader(
      'Set-Cookie',
      `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookie}`,
    );
  }

  async function currentUser(req) {
    const token = sessionTokenFromRequest(req);
    if (!token) return { user: null, token: null };
    const user = await authService.authenticateSession(token);
    if (!user) return { user: null, token };
    return { user, token };
  }

  /* ---------------- auth endpoints ---------------- */

  async function handleAuth(req, res, method, pathname) {
    if (pathname === '/auth/login') {
      if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
      if (!isSameOrigin(req, config)) return sendJson(res, 403, { error: 'cross_origin_request' });
      const text = await readBody(req, LIMIT_AUTH);
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return sendJson(res, 400, { error: 'invalid_json' });
      }
      if (!isPlainObject(body)) return sendJson(res, 400, { error: 'invalid_json' });
      const email = typeof body.email === 'string' ? body.email : '';
      const password = typeof body.password === 'string' ? body.password : '';
      try {
        const result = await authService.login(email, password, { ip: clientIp(req) });
        setSessionCookie(res, result.token, result.expiresAt);
        return sendJson(res, 200, {
          ok: true,
          user: { id: result.user.id, email: result.user.email },
        });
      } catch (err) {
        if (err instanceof AppError && err.statusCode === 401) {
          return sendJson(res, 401, { error: 'invalid_credentials' });
        }
        if (err instanceof AppError && err.statusCode === 429) {
          return sendJson(res, 429, {
            error: 'too_many_attempts',
            error_description: err.message,
          }, { headers: { 'Retry-After': '300' } });
        }
        throw err;
      }
    }

    if (pathname === '/auth/logout') {
      if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
      if (!isSameOrigin(req, config)) return sendJson(res, 403, { error: 'cross_origin_request' });
      const token = sessionTokenFromRequest(req);
      await authService.logout(token);
      clearSessionCookie(res);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/auth/me') {
      if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
      const { user } = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      return sendJson(res, 200, { user: { id: user.id, email: user.email } });
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  /* ---------------- admin API ---------------- */

  async function handleAdmin(req, res, method, pathname) {
    const { user } = await currentUser(req);
    if (!user) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    if (method !== 'GET' && method !== 'HEAD' && !isSameOrigin(req, config)) {
      return sendJson(res, 403, { error: 'cross_origin_request' });
    }

    if (pathname === '/_admin/health') {
      if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/_admin/routes') {
      if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
      return sendJson(res, 200, { routes: manager.getRoutes() });
    }
    if (pathname === '/_admin/metrics') {
      if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
      return sendJson(res, 200, {
        ...manager.getMetrics(),
        database: databasesService.getTelemetry(),
      });
    }
    if (pathname === '/_admin/deploy') {
      if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
      const text = await readBody(req, LIMIT_ADMIN_DEPLOY);
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return sendJson(res, 400, { error: 'invalid_json' });
      }
      const descriptor = await manager.deploy(body);
      return sendJson(res, 200, { route: descriptor });
    }
    if (pathname.startsWith('/_admin/routes/')) {
      if (method !== 'DELETE') return sendMethodNotAllowed(res, 'DELETE');
      const rest = pathname.slice('/_admin/routes/'.length);
      if (rest === '') throw new HttpError(400, 'route is required', 'validation_error');
      let decoded;
      try {
        decoded = decodeURIComponent(rest);
      } catch {
        throw new HttpError(400, 'Invalid route encoding', 'validation_error');
      }
      const normalized = normalizeRouteParam(decoded);
      const result = await manager.remove(normalized);
      return sendJson(res, 200, result);
    }
    if (pathname === '/_admin/databases') {
      if (method === 'GET') {
        const result = await databasesService.listDatabases();
        return sendJson(res, 200, result);
      }
      if (method === 'POST') {
        const text = await readBody(req, LIMIT_ADMIN_DEPLOY);
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          return sendJson(res, 400, { error: 'invalid_json' });
        }
        const result = await databasesService.createDatabase(body);
        return sendJson(res, 201, result);
      }
      return sendMethodNotAllowed(res, 'GET, POST');
    }
    if (pathname.startsWith('/_admin/databases/')) {
      const rest = pathname.slice('/_admin/databases/'.length);
      if (rest.endsWith('/rotate-key')) {
        if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
        const rawSlug = rest.slice(0, -'/rotate-key'.length);
        let slug;
        try {
          slug = decodeURIComponent(rawSlug);
        } catch {
          throw new HttpError(400, 'Invalid database slug encoding', 'validation_error');
        }
        if (!slug || slug.includes('/')) throw new HttpError(400, 'Invalid database slug', 'validation_error');
        const result = await databasesService.rotateApiKey(slug);
        return sendJson(res, 200, result);
      }
      if (method !== 'DELETE') return sendMethodNotAllowed(res, 'DELETE');
      let slug;
      try {
        slug = decodeURIComponent(rest);
      } catch {
        throw new HttpError(400, 'Invalid database slug encoding', 'validation_error');
      }
      if (!slug || slug.includes('/')) throw new HttpError(400, 'Invalid database slug', 'validation_error');
      const result = await databasesService.deleteDatabase(slug);
      return sendJson(res, 200, result);
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  /* ---------------- database provider API (/db/v1) ---------------- */

  async function readJsonBody(req, limit) {
    const text = await readBody(req, limit);
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(400, 'invalid_json', 'invalid_json');
    }
  }

  function dbApiKey(req) {
    const headerKey = req.headers['x-api-key'];
    if (typeof headerKey === 'string' && headerKey.trim() !== '') return headerKey.trim();
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
      const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authHeader.trim());
      if (match) return match[1];
    }
    return '';
  }

  function dbOperationLabel(method, rest, segments, options = {}) {
    if (options.isInfo) return method === 'GET' ? 'health' : 'other';
    if (!Array.isArray(segments)) return 'other';
    if (segments.length === 1 && segments[0] === 'tables') {
      if (method === 'GET') return 'tables.list';
      if (method === 'POST') return 'tables.create';
      return 'other';
    }
    if (segments.length === 2 && segments[0] === 'tables' && method === 'DELETE') return 'tables.drop';
    if (segments[0] === 'tables' && segments[2] === 'rows') {
      if (segments.length === 3) {
        if (method === 'GET') return 'rows.list';
        if (method === 'POST') return 'rows.insert';
        if (method === 'PATCH') return 'rows.updateWhere';
        if (method === 'DELETE') return 'rows.deleteWhere';
        return 'other';
      }
      if (segments.length === 4 && segments[3] === 'query' && method === 'POST') return 'rows.query';
      if (segments.length === 4) {
        if (method === 'GET') return 'rows.get';
        if (method === 'PATCH') return 'rows.update';
        if (method === 'DELETE') return 'rows.delete';
        return 'other';
      }
    }
    return 'other';
  }

  async function handleDbApi(req, res, url, method, pathname) {
    if (method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key');
      res.setHeader('Access-Control-Max-Age', '600');
      return sendEmpty(res, 204);
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate');
    const started = performance.now();
    let op = 'other';
    let recorded = false;
    const telemetry = databasesService.telemetry;
    const record = (ok) => {
      if (recorded) return;
      recorded = true;
      telemetry?.recordRequest?.(op, performance.now() - started, ok);
    };
    const setOp = (label) => {
      op = label;
    };
    try {
      const status = await handleDbApiRequest(req, res, url, method, pathname, setOp);
      record(status >= 200 && status < 400);
      return status;
    } catch (err) {
      record(false);
      throw err;
    }
  }

  async function handleDbApiRequest(req, res, url, method, pathname, setOp) {
    if (pathname !== '/db/v1' && !pathname.startsWith('/db/v1/')) {
      setOp('other');
      return sendJson(res, 404, { error: 'not_found' });
    }
    let rest = pathname.slice('/db/v1'.length);
    if (rest.startsWith('/')) rest = rest.slice(1);
    if (rest.endsWith('/')) rest = rest.slice(0, -1);
    if (rest === '') {
      setOp(dbOperationLabel(method, rest, [], { isInfo: true }));
      if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
      return sendJson(res, 200, {
        ok: true,
        service: 'zlambda-db',
        version: 1,
        endpoints: [
          'GET /db/v1/tables',
          'POST /db/v1/tables',
          'DELETE /db/v1/tables/:table',
          'GET /db/v1/tables/:table/rows',
          'POST /db/v1/tables/:table/rows',
          'POST /db/v1/tables/:table/rows/query',
          'GET /db/v1/tables/:table/rows/:id',
          'PATCH /db/v1/tables/:table/rows/:id',
          'DELETE /db/v1/tables/:table/rows/:id',
          'PATCH /db/v1/tables/:table/rows',
          'DELETE /db/v1/tables/:table/rows',
        ],
      });
    }
    let segments;
    try {
      segments = rest.split('/').map((part) => decodeURIComponent(part));
    } catch {
      setOp('other');
      throw new HttpError(400, 'Invalid path encoding', 'validation_error');
    }
    const apiKey = dbApiKey(req);
    let authInfo = null;
    if (apiKey) authInfo = await databasesService.authenticateApiKey(apiKey);
    if (!authInfo) {
      setOp('auth');
      return sendJson(res, 401, { error: 'unauthorized' }, { headers: { 'WWW-Authenticate': 'Bearer' } });
    }
    const { slug } = authInfo;
    setOp(dbOperationLabel(method, rest, segments));

    if (segments.length === 1 && segments[0] === 'tables') {
      if (method === 'GET') {
        return sendJson(res, 200, await databasesService.listTables(slug));
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, LIMIT_DB);
        const result = await databasesService.createTable(slug, body);
        return sendJson(res, 201, result);
      }
      return sendMethodNotAllowed(res, 'GET, POST');
    }
    if (segments.length === 2 && segments[0] === 'tables') {
      const table = segments[1];
      if (method === 'DELETE') {
        const ifExists = url.searchParams.get('ifExists') === 'true';
        return sendJson(res, 200, await databasesService.dropTable(slug, table, { ifExists }));
      }
      return sendMethodNotAllowed(res, 'DELETE');
    }
    if (segments[0] === 'tables' && segments[2] === 'rows') {
      const table = segments[1];
      if (segments.length === 3) {
        if (method === 'GET') {
          const params = url.searchParams;
          const opts = {};
          if (params.has('limit')) {
            const raw = params.get('limit');
            if (!/^\d+$/.test(raw || '')) throw new HttpError(400, 'limit must be a non-negative integer', 'validation_error');
            opts.limit = Number(raw);
          }
          if (params.has('offset')) {
            const raw = params.get('offset');
            if (!/^\d+$/.test(raw || '')) throw new HttpError(400, 'offset must be a non-negative integer', 'validation_error');
            opts.offset = Number(raw);
          }
          if (params.has('orderBy')) opts.orderBy = params.get('orderBy');
          if (params.has('order')) opts.order = params.get('order');
          if (params.has('where')) {
            try {
              opts.where = JSON.parse(params.get('where'));
            } catch {
              throw new HttpError(400, 'where must be valid JSON', 'validation_error');
            }
          }
          return sendJson(res, 200, await databasesService.listRows(slug, table, opts));
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, LIMIT_DB);
          return sendJson(res, 201, await databasesService.insertRows(slug, table, body));
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req, LIMIT_DB);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new HttpError(400, 'body must be an object with where and set', 'validation_error');
          }
          return sendJson(res, 200, await databasesService.updateRows(slug, table, body));
        }
        if (method === 'DELETE') {
          const body = await readJsonBody(req, LIMIT_DB);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new HttpError(400, 'body must be an object with where', 'validation_error');
          }
          return sendJson(res, 200, await databasesService.deleteRows(slug, table, body));
        }
        return sendMethodNotAllowed(res, 'GET, POST, PATCH, DELETE');
      }
      if (segments.length === 4 && segments[3] === 'query') {
        if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
        const body = await readJsonBody(req, LIMIT_DB);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpError(400, 'body must be a JSON object', 'validation_error');
        }
        const { where, orderBy, order, limit, offset } = body;
        const opts = {};
        if (where !== undefined) opts.where = where;
        if (orderBy !== undefined) opts.orderBy = orderBy;
        if (order !== undefined) opts.order = order;
        if (limit !== undefined) opts.limit = limit;
        if (offset !== undefined) opts.offset = offset;
        return sendJson(res, 200, await databasesService.listRows(slug, table, opts));
      }
      if (segments.length === 4) {
        const id = segments[3];
        if (method === 'GET') {
          return sendJson(res, 200, await databasesService.getRow(slug, table, id));
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req, LIMIT_DB);
          return sendJson(res, 200, await databasesService.updateRow(slug, table, id, body));
        }
        if (method === 'DELETE') {
          return sendJson(res, 200, await databasesService.deleteRow(slug, table, id));
        }
        return sendMethodNotAllowed(res, 'GET, PATCH, DELETE');
      }
    }
    return sendJson(res, 404, { error: 'not_found' });
  }

  /* ---------------- loopback Firestore-emulator facade (/v1) ---------------- */

  function sendFirestoreError(res, statusCode, firestoreStatus, message) {
    return sendJson(res, statusCode, {
      error: {
        code: statusCode,
        message: message || firestoreStatus || 'Firestore error',
        status: firestoreStatus || 'INTERNAL',
      },
    });
  }

  function decodeCompatSegment(segment, label) {
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', `Invalid ${label} encoding`);
    }
    if (decoded === '' || decoded.includes('/')) {
      throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', `Invalid ${label}`);
    }
    return decoded;
  }

  function parseCompatPath(pathname) {
    const parts = pathname.split('/');
    if (parts[1] !== 'v1' || parts[2] !== 'projects' || parts[4] !== 'databases' || parts.length < 7) {
      return null;
    }
    const project = decodeCompatSegment(parts[3], 'project');
    const database = decodeCompatSegment(parts[5], 'database');
    const prefix = `projects/${project}/databases/${database}/documents`;
    const kindSegment = decodeCompatSegment(parts[6], 'document endpoint');
    if (kindSegment === 'documents:runQuery') {
      if (parts.length === 7) return { kind: 'runQuery', prefix };
      throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', 'Invalid documents:runQuery path');
    }
    if (kindSegment !== 'documents') return null;
    if (parts.length < 8) {
      throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', 'Invalid document path');
    }
    if (parts.length > 9) {
      throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', 'Nested collection paths are not supported');
    }
    if (parts.length === 8) {
      return { kind: 'collection', prefix, collection: decodeCompatSegment(parts[7], 'collection') };
    }
    return {
      kind: 'document',
      prefix,
      collection: decodeCompatSegment(parts[7], 'collection'),
      docId: decodeCompatSegment(parts[8], 'document id'),
    };
  }

  async function handleFirestoreCompat(req, res, method, pathname) {
    try {
      const parsed = parseCompatPath(pathname);
      if (!parsed) {
        throw new FirestoreCompatError(404, 'NOT_FOUND', 'Firestore endpoint not found');
      }
      if (parsed.kind === 'runQuery') {
        if (method !== 'POST') throw new FirestoreCompatError(404, 'NOT_FOUND', 'Firestore endpoint not found');
        const text = await readBody(req, LIMIT_MCP);
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
        }
        if (!isPlainObject(body)) throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', 'Request body must be a JSON object');
        const rows = await firestoreCompatService.runQuery({
          structuredQuery: body.structuredQuery,
          prefix: parsed.prefix,
        });
        return sendJson(res, 200, rows);
      }
      if (parsed.kind === 'collection') {
        if (method !== 'GET') throw new FirestoreCompatError(404, 'NOT_FOUND', 'Firestore endpoint not found');
        const url = new URL(req.url, 'http://127.0.0.1');
        let pageSize = 300;
        if (url.searchParams.has('pageSize')) {
          const raw = url.searchParams.get('pageSize');
          if (!/^\d+$/.test(raw || '')) throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', 'Invalid pageSize');
          pageSize = Number(raw);
        }
        const pageToken = url.searchParams.get('pageToken') || '';
        const result = await firestoreCompatService.listDocuments({
          collection: parsed.collection,
          pageSize,
          pageToken,
          prefix: parsed.prefix,
        });
        return sendJson(res, 200, result);
      }
      if (parsed.kind === 'document') {
        if (method === 'GET') {
          const doc = await firestoreCompatService.getDocument({
            collection: parsed.collection,
            docId: parsed.docId,
            prefix: parsed.prefix,
          });
          return sendJson(res, 200, doc);
        }
        if (method === 'DELETE') {
          const result = await firestoreCompatService.deleteDocument({
            collection: parsed.collection,
            docId: parsed.docId,
          });
          return sendJson(res, 200, result);
        }
        if (method === 'PATCH') {
          const url = new URL(req.url, 'http://127.0.0.1');
          const text = await readBody(req, LIMIT_MCP);
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
          }
          const updateMask = url.searchParams.getAll('updateMask.fieldPaths');
          let exists;
          if (url.searchParams.has('currentDocument.exists')) {
            const rawExists = url.searchParams.get('currentDocument.exists');
            if (rawExists === 'true') exists = true;
            else if (rawExists === 'false') exists = false;
            else throw new FirestoreCompatError(400, 'INVALID_ARGUMENT', 'Invalid currentDocument.exists');
          }
          const updateTime = url.searchParams.get('currentDocument.updateTime') || undefined;
          const doc = await firestoreCompatService.patchDocument({
            collection: parsed.collection,
            docId: parsed.docId,
            body,
            updateMask,
            exists,
            updateTime,
            prefix: parsed.prefix,
          });
          return sendJson(res, 200, doc);
        }
        throw new FirestoreCompatError(404, 'NOT_FOUND', 'Firestore endpoint not found');
      }
      throw new FirestoreCompatError(404, 'NOT_FOUND', 'Firestore endpoint not found');
    } catch (err) {
      if (err instanceof FirestoreCompatError) {
        return sendFirestoreError(res, err.statusCode, err.firestoreStatus, err.firestoreMessage);
      }
      if (err instanceof HttpError) {
        if (err.statusCode === 413) return sendFirestoreError(res, 413, 'RESOURCE_EXHAUSTED', 'Request body too large');
        return sendFirestoreError(res, err.statusCode === 400 ? 400 : 500, err.statusCode === 400 ? 'INVALID_ARGUMENT' : 'INTERNAL', err.message);
      }
      logError(`[control] Firestore compat error on ${req.method} ${pathname}: ${err?.stack || err}`);
      return sendFirestoreError(res, 500, 'INTERNAL', 'Internal server error');
    }
  }

  /* ---------------- public OAuth + MCP ---------------- */

  async function handlePublic(req, res, url, method, pathname) {
    if (method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version, Accept');
      res.setHeader('Access-Control-Max-Age', '600');
      return sendEmpty(res, 204);
    }

    const metadataPath =
      pathname === '/.well-known/oauth-protected-resource' || pathname === '/.well-known/oauth-protected-resource/mcp';
    if (metadataPath) {
      if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
      return sendJson(res, 200, oauthService.protectedResourceMetadata(), { cacheControl: 'public, max-age=300' });
    }
    const asMetadataPath =
      pathname === '/.well-known/oauth-authorization-server' || pathname === '/.well-known/oauth-authorization-server/mcp';
    if (asMetadataPath) {
      if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
      return sendJson(res, 200, oauthService.authorizationServerMetadata(), { cacheControl: 'public, max-age=300' });
    }

    if (pathname === '/oauth/register') {
      if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
      const text = await readBody(req, LIMIT_DCR);
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return sendJson(res, 400, {
          error: 'invalid_client_metadata',
          error_description: 'Request body must be valid JSON',
        });
      }
      try {
        const result = oauthService.registerClient(body, { ip: clientIp(req) });
        return sendJson(res, result.status || 201, result.body);
      } catch (err) {
        if (err instanceof OAuthError) return sendOAuthError(res, err);
        throw err;
      }
    }

    if (pathname === '/oauth/authorize') {
      if (method === 'GET') {
        const { user } = await currentUser(req);
        const params = {};
        for (const [key, value] of url.searchParams) {
          Object.defineProperty(params, key, { value, enumerable: true, writable: true, configurable: true });
        }
        const result = oauthService.validateAuthorizationRequest(params);
        if (result.kind === 'consent') {
          return sendHtml(res, 200, oauthService.renderConsentPage(result, { user }));
        }
        if (result.kind === 'redirect') return sendRedirect(res, result.location, 302);
        return sendHtml(res, result.status || 400, oauthService.renderErrorPage(result.message || 'Invalid request'));
      }
      if (method === 'POST') {
        if (!isSameOrigin(req, config)) return sendJson(res, 403, { error: 'cross_origin_request' });
        const text = await readBody(req, LIMIT_AUTHORIZE);
        const params = parseForm(text);
        const preValidation = oauthService.validateAuthorizationRequest(params);
        if (preValidation.kind === 'redirect') return sendRedirect(res, preValidation.location, 302);
        if (preValidation.kind !== 'consent') {
          return sendHtml(res, preValidation.status || 400, oauthService.renderErrorPage(preValidation.message || 'Invalid request'));
        }
        let { user } = await currentUser(req);
        let newSession = null;
        let loginError = null;
        if (!user && params.decision === 'approve'
          && (typeof params.email === 'string' || typeof params.password === 'string')) {
          try {
            const session = await authService.login(params.email || '', params.password || '', {
              ip: clientIp(req),
            });
            user = session.user;
            newSession = session;
          } catch (err) {
            if (err instanceof AppError && err.statusCode === 401) {
              loginError = 'ACCESS DENIED — INVALID EMAIL OR PASSWORD';
            } else if (err instanceof AppError && err.statusCode === 429) {
              loginError = 'TOO MANY LOGIN ATTEMPTS — TRY AGAIN LATER';
            } else {
              throw err;
            }
          }
        }

        if (loginError) {
          return sendHtml(res, 401, oauthService.renderConsentPage(preValidation, { user: null, error: loginError }));
        }

        const result = oauthService.decideAuthorization(params, { user });
        if (result.kind === 'redirect') {
          if (newSession) setSessionCookie(res, newSession.token, newSession.expiresAt);
          return sendRedirect(res, result.location, result.status || 302);
        }
        if (result.kind === 'consent') {
          return sendHtml(
            res,
            result.status || 200,
            result.html || oauthService.renderConsentPage(preValidation, { user }),
          );
        }
        if (result.kind === 'login_required') {
          return sendHtml(res, 401, oauthService.renderConsentPage(preValidation, {
            user: null,
            error: 'SIGN IN TO AUTHORIZE',
          }));
        }
        return sendHtml(res, result.status || 400, oauthService.renderErrorPage(result.message || 'Invalid request'));
      }
      return sendMethodNotAllowed(res, 'GET, POST');
    }

    if (pathname === '/oauth/token') {
      if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
      const text = await readBody(req, LIMIT_TOKEN);
      const params = parseForm(text);
      const extraHeaders = { Pragma: 'no-cache' };
      try {
        const tokens = await oauthService.exchangeToken(params);
        return sendJson(res, 200, tokens, { headers: extraHeaders });
      } catch (err) {
        if (err instanceof OAuthError) return sendOAuthError(res, err, extraHeaders);
        throw err;
      }
    }

    if (pathname === '/mcp') {
      if (method !== 'POST') return sendMethodNotAllowed(res, 'POST, OPTIONS');
      const tokenAuth = oauthService.authenticate(req.headers.authorization);
      if (!tokenAuth.ok) {
        if (tokenAuth.reason === 'missing') {
          return sendJson(res, 401, { error: 'invalid_token' }, {
            headers: { 'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"` },
          });
        }
        if (tokenAuth.reason === 'insufficient_scope') {
          return sendJson(res, 403, {
            error: 'insufficient_scope',
            error_description: tokenAuth.description,
          }, {
            headers: {
              'WWW-Authenticate': `Bearer error="insufficient_scope", scope="mcp:deploy", resource_metadata="${resourceMetadataUrl}"`,
            },
          });
        }
        const description = sanitizeHeaderValue(tokenAuth.description || 'Invalid or expired access token');
        return sendJson(res, 401, {
          error: 'invalid_token',
          error_description: description,
        }, {
          headers: {
            'WWW-Authenticate': `Bearer error="invalid_token", error_description="${description}", resource_metadata="${resourceMetadataUrl}"`,
          },
        });
      }

      const text = await readBody(req, LIMIT_MCP);
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
      }

      const isBatch = Array.isArray(parsed);
      if (isBatch && parsed.length === 0) {
        return sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
      }

      const messages = isBatch ? parsed : [parsed];
      const responses = [];
      for (const message of messages) {
        const response = await mcpHandler.handleMessage(message);
        if (response) responses.push(response);
      }

      if (responses.length === 0) {
        return sendEmpty(res, 202);
      }

      let protocolHeader = null;
      const reqProto = req.headers['mcp-protocol-version'];
      if (typeof reqProto === 'string' && reqProto.trim() !== '') protocolHeader = reqProto.trim();
      for (const message of messages) {
        if (message && typeof message === 'object' && !Array.isArray(message) && message.method === 'initialize') {
          protocolHeader = mcpHandler.negotiateVersion(isPlainObject(message.params) ? message.params : {});
        }
      }
      const headers = {};
      if (protocolHeader) headers['MCP-Protocol-Version'] = protocolHeader;
      const payload = isBatch ? responses : responses[0];
      return sendJson(res, 200, payload, { headers });
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  /* ---------------- static UI ---------------- */

  async function serveHtmlFile(res, filePath, method, cacheControl) {
    let data;
    try {
      data = await readFile(filePath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return sendNotFound(res);
      throw new Error(`Failed to read static file: ${err?.code || err?.message || err}`);
    }
    return sendBytes(
      res,
      200,
      data,
      {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': data.length,
        'Cache-Control': cacheControl,
        'Content-Security-Policy': CSP,
        'X-Frame-Options': 'DENY',
      },
      method === 'HEAD',
    );
  }

  async function handleStatic(req, res, method, pathname) {
    if (method !== 'GET' && method !== 'HEAD') return sendNotFound(res);

    if (pathname === '/' || pathname === '/ui' || pathname === '/ui/') {
      return serveHtmlFile(res, path.join(config.publicDir, 'index.html'), method, 'no-store');
    }

    if (pathname.startsWith('/ui/')) {
      const filename = pathname.slice('/ui/'.length);
      if (!STATIC_FILENAME_RE.test(filename)) return sendNotFound(res);
      const filePath = path.resolve(uiDir, filename);
      if (!filePath.startsWith(`${path.resolve(uiDir)}${path.sep}`)) return sendNotFound(res);
      let data;
      try {
        data = await readFile(filePath);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR')) {
          return sendNotFound(res);
        }
        throw new Error(`Failed to read static file: ${err?.code || err?.message || err}`);
      }
      const contentType = staticMimeType(filename);
      const headers = {
        'Content-Type': contentType,
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
        'X-Frame-Options': 'DENY',
      };
      if (contentType.startsWith('text/html')) headers['Content-Security-Policy'] = CSP;
      return sendBytes(res, 200, data, headers, method === 'HEAD');
    }

    return sendNotFound(res);
  }

  /* ---------------- dispatcher ---------------- */

  async function route(req, res, url) {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = url.pathname;

    if (isPublicPath(pathname)) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version');
      return handlePublic(req, res, url, method, pathname);
    }
    if (pathname === '/auth' || pathname.startsWith('/auth/')) {
      return handleAuth(req, res, method, pathname);
    }
    if (pathname === '/db' || pathname.startsWith('/db/')) {
      return handleDbApi(req, res, url, method, pathname);
    }
    if (pathname === '/v1' || pathname.startsWith('/v1/')) {
      return handleFirestoreCompat(req, res, method, pathname);
    }
    if (pathname === '/_admin' || pathname.startsWith('/_admin/')) {
      return handleAdmin(req, res, method, pathname);
    }
    return handleStatic(req, res, method, pathname);
  }

  function sendFailure(req, res, err) {
    if (res.headersSent) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      return res.statusCode || 500;
    }
    let status = 500;
    let message = 'Internal server error';
    const headers = {};
    if (err instanceof FirestoreHttpError) {
      if (err.statusCode === 404 || err.statusCode === 409 || err.statusCode === 400) {
        status = err.statusCode;
        message = err.message || 'Firestore request failed';
      } else {
        status = 502;
        message = 'Database backend error';
        logError(`[control] Firestore error on ${req.method} ${req.url?.split('?')[0] || ''}: ${err.message}`);
      }
    } else if (err instanceof AppError || err instanceof HttpError) {
      status = Number.isInteger(err.statusCode) ? err.statusCode : 500;
      if (status < 400 || status > 599) status = 500;
      if (err.expose !== false) message = err.message || message;
      else logError(`[control] ${req.method} ${req.url?.split('?')[0] || ''} failed: ${err.message}`);
    } else {
      logError(`[control] Unhandled error on ${req.method} ${req.url?.split('?')[0] || ''}: ${err?.stack || err}`);
    }
    if (status === 413) headers.Connection = 'close';
    return sendJson(res, status, { error: message }, { headers });
  }

  const server = http.createServer((req, res) => {
    let pathnameForLog = '';
    (async () => {
      let status = 500;
      try {
        let url;
        try {
          if (typeof req.url !== 'string' || req.url === '') throw new Error('missing url');
          url = new URL(req.url, 'http://127.0.0.1');
        } catch {
          status = sendJson(res, 400, { error: 'bad_request' });
          return;
        }
        pathnameForLog = url.pathname;
        status = await route(req, res, url);
      } catch (err) {
        status = sendFailure(req, res, err);
      } finally {
        log(`[http] ${req.method} ${pathnameForLog || '(invalid)'} -> ${status || res.statusCode || 500}`);
      }
    })().catch((err) => {
      logError(`[control] request handler crashed: ${err?.stack || err}`);
      if (!res.headersSent) {
        try {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end('{"error":"Internal server error"}');
        } catch {
          // ignore
        }
      } else {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      }
    });
  });

  server.auth = authService;
  server.oauth = oauthService;
  server.mcp = mcpHandler;
  server.databases = databasesService;
  server.firestoreCompat = firestoreCompatService;
  return server;
}

export async function startControlServer({
  config,
  manager,
  auth,
  oauth,
  mcp,
  databases,
  firestore = null,
  firestoreCompat = null,
  telemetry = null,
  logger = console,
} = {}) {
  let authService = auth;
  let ownsAuth = false;
  if (!authService) {
    authService = createAuthService(config, { logger });
    await authService.init();
    ownsAuth = true;
  }
  let databasesService = databases;
  let ownsDatabases = false;
  let firestoreService = firestore;
  if (!databasesService) {
    const telemetryService = telemetry || new DbTelemetry({
      ttlMs: config.dbCacheTtlMs,
      maxEntries: config.dbCacheMaxEntries,
    });
    if (!firestoreService) {
      firestoreService = createFirestoreClient(config, {
        logger,
        onRequest: (event) => telemetryService.recordFirestore(event.kind),
      });
    }
    databasesService = new DatabaseManager({
      config,
      firestore: firestoreService,
      logger,
      telemetry: telemetryService,
    });
    await databasesService.init();
    ownsDatabases = true;
  }
  const oauthService = oauth || new OAuthService({ config, logger });
  const mcpHandler = mcp || new McpHandler({ manager, logger });
  const server = createControlServer({
    config,
    manager,
    auth: authService,
    oauth: oauthService,
    mcp: mcpHandler,
    databases: databasesService,
    firestore: firestoreService,
    firestoreCompat,
    telemetry: telemetry || databasesService.telemetry,
    logger,
  });

  try {
    await new Promise((resolve, reject) => {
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
      server.listen(config.controlPort, config.controlHost);
    });
  } catch (err) {
    if (ownsAuth) {
      try {
        await authService.close();
      } catch {
        // ignore
      }
    }
    if (ownsDatabases) {
      try {
        await databasesService.close();
      } catch {
        // ignore
      }
    }
    throw err;
  }

  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      await new Promise((resolve) => {
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(fallback);
          resolve();
        };
        const fallback = setTimeout(() => {
          try {
            server.closeAllConnections?.();
          } catch {
            // ignore
          }
          finish();
        }, 3000);
        fallback.unref?.();
        try {
          server.close(() => finish());
        } catch {
          finish();
          return;
        }
        try {
          server.closeIdleConnections?.();
        } catch {
          // ignore
        }
      });
      if (ownsDatabases) {
        try {
          await databasesService.close();
        } catch (err) {
          (logger.warn || logger.error || logger.log)?.call(
            logger,
            `[control] databases close error: ${err?.message || err}`,
          );
        }
      }
      if (ownsAuth) {
        try {
          await authService.close();
        } catch (err) {
          (logger.warn || logger.error || logger.log)?.call(
            logger,
            `[control] auth close error: ${err?.message || err}`,
          );
        }
      }
    })();
    return closePromise;
  };

  return {
    server,
    auth: authService,
    oauth: oauthService,
    mcp: mcpHandler,
    databases: databasesService,
    close,
  };
}
