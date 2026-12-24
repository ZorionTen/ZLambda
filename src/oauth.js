import crypto from 'node:crypto';

const DEFAULT_SCOPE = 'mcp:deploy';
const AUTH_CODE_TTL_SEC = 300;
const ACCESS_TOKEN_TTL_SEC = 3600;
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;
const REGISTER_LIMIT = 20;
const REGISTER_WINDOW_MS = 60 * 1000;
const MAX_CONSUMED_ENTRIES = 20000;
const MAX_TOKEN_LENGTH = 16384;
const BAS64URL_RE = /^[A-Za-z0-9_-]+$/;

export class OAuthError extends Error {
  constructor(statusCode, error, errorDescription, { headers, retryAfter } = {}) {
    super(errorDescription || error);
    this.name = 'OAuthError';
    this.statusCode = statusCode;
    this.error = error;
    this.errorDescription = errorDescription;
    const merged = { ...(headers || {}) };
    if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
      merged['Retry-After'] = String(Math.max(0, Math.ceil(retryAfter)));
    }
    this.headers = merged;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function base64urlJson(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function splitScope(scope) {
  if (typeof scope !== 'string') return [];
  const seen = new Set();
  const out = [];
  for (const token of scope.trim().split(/\s+/)) {
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function errorPageHtml(message) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>OAUTH ERROR · ZLAMBDA</title>
<link rel="stylesheet" href="/ui/styles.css">
</head>
<body>
<div class="login-screen">
  <div class="login-wrap">
    <div class="login-brand">
      <span class="logo">ZLAMBDA</span>
      <span class="login-brand-sub">OAUTH // REQUEST REJECTED</span>
    </div>
    <section class="panel login-panel" aria-labelledby="oauth-error-title">
      <h1 id="oauth-error-title">OAUTH ERROR</h1>
      <div class="alert alert-error" role="alert">${escapeHtml(message)}</div>
    </section>
    <p class="login-foot">ZLAMBDA // DYNAMIC RELEASE GATEWAY · MCP: /mcp</p>
  </div>
</div>
</body>
</html>
`;
}

export class OAuthService {
  constructor({
    config,
    logger = console,
    now = () => Date.now(),
    authCodeTtlSec = undefined,
    accessTokenTtlSec = undefined,
    refreshTokenTtlSec = undefined,
  } = {}) {
    if (!config || typeof config !== 'object') throw new Error('OAuthService requires config');
    if (typeof config.publicUrl !== 'string' || config.publicUrl === '') {
      throw new Error('OAuthService requires config.publicUrl');
    }
    if (typeof config.oauthSecret !== 'string' || config.oauthSecret === '') {
      throw new Error('OAuthService requires config.oauthSecret');
    }
    this.config = config;
    this.logger = logger || console;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.issuer = String(config.publicUrl).replace(/\/+$/, '');
    this.resource = `${this.issuer}/mcp`;
    this.scope = DEFAULT_SCOPE;
    this.key = config.oauthSecret;
    this.codeTtlSec = this._ttl(authCodeTtlSec, config.oauthCodeTtlSec, AUTH_CODE_TTL_SEC);
    this.accessTtlSec = this._ttl(accessTokenTtlSec, config.oauthAccessTtlSec, ACCESS_TOKEN_TTL_SEC);
    this.refreshTtlSec = this._ttl(refreshTokenTtlSec, config.oauthRefreshTtlSec, REFRESH_TOKEN_TTL_SEC);
    this.consumed = new Map();
    this._consumeCounter = 0;
    this.registrationHits = new Map();
  }

  _ttl(override, configValue, fallback) {
    const pick = override !== undefined ? override : configValue;
    if (pick === undefined) return fallback;
    const n = Number(pick);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.floor(n);
  }

  _nowMs() {
    return Number(this.now());
  }

  _nowSec() {
    return Math.floor(this._nowMs() / 1000);
  }

  _sign(payload) {
    const body = base64urlJson(payload);
    const sig = crypto.createHmac('sha256', this.key).update(body, 'utf8').digest('base64url');
    return `${body}.${sig}`;
  }

  _verify(token, expectedTyp) {
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    if (!BAS64URL_RE.test(body) || !BAS64URL_RE.test(sig)) return null;
    const expectedSig = crypto.createHmac('sha256', this.key).update(body, 'utf8').digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    let payload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!isPlainObject(payload)) return null;
    if (payload.typ !== expectedTyp) return null;
    if (expectedTyp === 'client') {
      if (payload.exp !== undefined) {
        if (typeof payload.exp !== 'number' || this._nowSec() >= payload.exp) return null;
      }
      return payload;
    }
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
    if (this._nowSec() >= payload.exp) return null;
    return payload;
  }

  _sweepConsumed() {
    const nowMs = this._nowMs();
    for (const [jti, expMs] of this.consumed) {
      if (typeof expMs !== 'number' || expMs <= nowMs) this.consumed.delete(jti);
    }
  }

  _consume(jti, expMs) {
    if (typeof jti !== 'string' || jti === '') return false;
    this._consumeCounter += 1;
    if (this._consumeCounter >= 256) {
      this._consumeCounter = 0;
      this._sweepConsumed();
    }
    if (this.consumed.has(jti)) return false;
    if (this.consumed.size >= MAX_CONSUMED_ENTRIES) {
      this._sweepConsumed();
      while (this.consumed.size >= MAX_CONSUMED_ENTRIES) {
        const oldest = this.consumed.keys().next();
        if (oldest.done) break;
        this.consumed.delete(oldest.value);
      }
    }
    this.consumed.set(jti, expMs);
    return true;
  }

  /* ---------------- metadata ---------------- */

  protectedResourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: [this.scope],
      bearer_methods_supported: ['header'],
      resource_name: 'ZLambda MCP',
    };
  }

  authorizationServerMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      registration_endpoint: `${this.issuer}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      scopes_supported: [this.scope],
      authorization_response_iss_parameter_supported: true,
    };
  }

  /* ---------------- dynamic client registration ---------------- */

  _checkRegistrationRate(ip) {
    const key = typeof ip === 'string' && ip.trim() !== '' ? ip.trim() : 'unknown';
    const nowMs = this._nowMs();
    const cutoff = nowMs - REGISTER_WINDOW_MS;
    let hits = this.registrationHits.get(key) || [];
    hits = hits.filter((t) => typeof t === 'number' && t > cutoff);
    if (hits.length >= REGISTER_LIMIT) {
      this.registrationHits.set(key, hits);
      throw new OAuthError(429, 'too_many_requests', 'Too many client registration requests; retry later', {
        retryAfter: 60,
      });
    }
    hits.push(nowMs);
    this.registrationHits.set(key, hits);
    if (this.registrationHits.size > 5000) {
      for (const [k, arr] of this.registrationHits) {
        if (!arr || arr.length === 0 || arr[arr.length - 1] <= cutoff) this.registrationHits.delete(k);
      }
    }
  }

  _validateRedirectUri(raw) {
    if (typeof raw !== 'string') return false;
    if (raw.length === 0 || raw.length > 512) return false;
    if (raw !== raw.trim()) return false;
    if (/[\x00-\x1f\x7f]/.test(raw)) return false;
    if (raw.includes('#')) return false;
    let url;
    try {
      url = new URL(raw);
    } catch {
      return false;
    }
    if (url.hash !== '') return false;
    if (url.username !== '' || url.password !== '') return false;
    if (url.protocol === 'https:') return true;
    if (url.protocol === 'http:') {
      const host = url.hostname.toLowerCase();
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    }
    return false;
  }

  registerClient(body, { ip } = {}) {
    this._checkRegistrationRate(ip);
    if (!isPlainObject(body)) {
      throw new OAuthError(400, 'invalid_client_metadata', 'Client metadata must be a JSON object');
    }

    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length < 1 || redirectUris.length > 10) {
      throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uris must be an array of 1 to 10 URIs');
    }
    for (const uri of redirectUris) {
      if (!this._validateRedirectUri(uri)) {
        throw new OAuthError(
          400,
          'invalid_redirect_uri',
          'redirect_uris must contain valid https URLs (or http for localhost/127.0.0.1/[::1]) without fragments or credentials',
        );
      }
    }

    let name = 'MCP client';
    if (body.client_name !== undefined && body.client_name !== null) {
      if (typeof body.client_name !== 'string') {
        throw new OAuthError(400, 'invalid_client_metadata', 'client_name must be a string');
      }
      const trimmed = body.client_name.trim();
      if (trimmed !== '') name = trimmed;
      if (name.length > 100) {
        throw new OAuthError(400, 'invalid_client_metadata', 'client_name must be at most 100 characters');
      }
      if (/[\x00-\x1f\x7f]/.test(name)) {
        throw new OAuthError(400, 'invalid_client_metadata', 'client_name must not contain control characters');
      }
    }

    let grantTypes = ['authorization_code', 'refresh_token'];
    if (body.grant_types !== undefined && body.grant_types !== null) {
      if (!Array.isArray(body.grant_types) || body.grant_types.length === 0) {
        throw new OAuthError(400, 'invalid_client_metadata', 'grant_types must be a non-empty array');
      }
      const seen = new Set();
      for (const g of body.grant_types) {
        if (g !== 'authorization_code' && g !== 'refresh_token') {
          throw new OAuthError(400, 'invalid_client_metadata', 'grant_types may only contain authorization_code and refresh_token');
        }
        seen.add(g);
      }
      if (!seen.has('authorization_code')) {
        throw new OAuthError(400, 'invalid_client_metadata', 'grant_types must include authorization_code');
      }
      grantTypes = [...seen];
    }

    let responseTypes = ['code'];
    if (body.response_types !== undefined && body.response_types !== null) {
      if (!Array.isArray(body.response_types) || body.response_types.length === 0) {
        throw new OAuthError(400, 'invalid_client_metadata', 'response_types must be a non-empty array');
      }
      for (const r of body.response_types) {
        if (r !== 'code') {
          throw new OAuthError(400, 'invalid_client_metadata', 'response_types may only contain code');
        }
      }
      responseTypes = ['code'];
    }

    let authMethod = 'none';
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== null) {
      if (body.token_endpoint_auth_method !== 'none' && body.token_endpoint_auth_method !== 'client_secret_post') {
        throw new OAuthError(400, 'invalid_client_metadata', 'token_endpoint_auth_method must be "none" or "client_secret_post"');
      }
      authMethod = body.token_endpoint_auth_method;
    }

    const cid = crypto.randomUUID();
    let clientSecret;
    let secretHash;
    if (authMethod === 'client_secret_post') {
      clientSecret = crypto.randomBytes(32).toString('base64url');
      secretHash = sha256Hex(clientSecret);
    }

    const payload = {
      typ: 'client',
      cid,
      name,
      redirect_uris: [...redirectUris],
      auth_method: authMethod,
      ...(secretHash ? { secret_hash: secretHash } : {}),
      iat: this._nowSec(),
    };
    const clientId = this._sign(payload);
    if (clientId.length > 1800) {
      throw new OAuthError(400, 'invalid_client_metadata', 'Client metadata too large');
    }

    const responseBody = {
      client_id: clientId,
      client_id_issued_at: payload.iat,
      client_name: name,
      redirect_uris: [...redirectUris],
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: authMethod,
      scope: this.scope,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    };

    return { status: 201, body: responseBody };
  }

  _verifyClient(clientId) {
    if (typeof clientId !== 'string' || clientId.length > 1800) return null;
    const payload = this._verify(clientId, 'client');
    if (!payload) return null;
    if (typeof payload.cid !== 'string' || payload.cid === '') return null;
    if (typeof payload.name !== 'string') return null;
    if (!Array.isArray(payload.redirect_uris) || payload.redirect_uris.length === 0) return null;
    if (!payload.redirect_uris.every((u) => typeof u === 'string')) return null;
    if (payload.auth_method !== 'none' && payload.auth_method !== 'client_secret_post') return null;
    if (payload.auth_method === 'client_secret_post') {
      if (typeof payload.secret_hash !== 'string' || !/^[0-9a-f]{64}$/.test(payload.secret_hash)) return null;
    }
    return payload;
  }

  _authenticateClient(params) {
    const clientId = params && typeof params.client_id === 'string' ? params.client_id : '';
    const client = this._verifyClient(clientId);
    if (!client) {
      throw new OAuthError(401, 'invalid_client', 'Client authentication failed');
    }
    if (client.auth_method === 'client_secret_post') {
      const provided = params && typeof params.client_secret === 'string' ? params.client_secret : '';
      if (provided === '' || !safeEqualStrings(sha256Hex(provided), client.secret_hash)) {
        throw new OAuthError(401, 'invalid_client', 'Client authentication failed');
      }
    }
    return client;
  }

  /* ---------------- authorization endpoint ---------------- */

  _redirectWith(redirectUri, values) {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  _errorRedirect(redirectUri, error, description, state) {
    return this._redirectWith(redirectUri, {
      error,
      error_description: description,
      state: typeof state === 'string' && state !== '' ? state : undefined,
      iss: this.issuer,
    });
  }

  validateAuthorizationRequest(rawParams) {
    const params = isPlainObject(rawParams) ? rawParams : {};
    const str = (key) => (typeof params[key] === 'string' ? params[key] : undefined);

    const clientId = str('client_id');
    const client = clientId ? this._verifyClient(clientId) : null;
    if (!client) {
      return { kind: 'html_error', status: 400, message: 'Invalid or unknown client_id.' };
    }

    const redirectUri = str('redirect_uri');
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      return { kind: 'html_error', status: 400, message: 'Invalid redirect_uri for this client.' };
    }

    const state = str('state');

    const responseType = str('response_type');
    if (responseType !== 'code') {
      return {
        kind: 'redirect',
        location: this._errorRedirect(redirectUri, 'unsupported_response_type', 'response_type must be "code"', state),
      };
    }

    const codeChallenge = str('code_challenge');
    const codeChallengeMethod = str('code_challenge_method');
    if (
      typeof codeChallenge !== 'string'
      || codeChallenge.length < 43
      || codeChallenge.length > 128
      || !/^[A-Za-z0-9_-]+$/.test(codeChallenge)
      || codeChallengeMethod !== 'S256'
    ) {
      return {
        kind: 'redirect',
        location: this._errorRedirect(
          redirectUri,
          'invalid_request',
          'PKCE S256 code_challenge required',
          state,
        ),
      };
    }

    let scope = this.scope;
    const rawScope = str('scope');
    if (rawScope !== undefined && rawScope.trim() !== '') {
      const requested = splitScope(rawScope);
      if (requested.length === 0 || requested.some((s) => s !== this.scope)) {
        return {
          kind: 'redirect',
          location: this._errorRedirect(redirectUri, 'invalid_scope', 'Only the "mcp:deploy" scope is supported', state),
        };
      }
      scope = this.scope;
    }

    let resource = this.resource;
    const rawResource = str('resource');
    if (rawResource !== undefined && rawResource !== '') {
      if (rawResource !== this.resource) {
        return {
          kind: 'redirect',
          location: this._errorRedirect(
            redirectUri,
            'invalid_target',
            `resource must be ${this.resource}`,
            state,
          ),
        };
      }
      resource = rawResource;
    }

    const normalized = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      ...(state !== undefined && state !== '' ? { state } : {}),
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      scope,
      resource,
    };

    return { kind: 'consent', client, params: normalized };
  }

  renderConsentPage(validation, { error, user = null } = {}) {
    const clientName = validation?.client?.name ?? 'Unknown client';
    const p = validation?.params || {};
    const signedInUser = user && typeof user.email === 'string' && user.email !== '' ? user : null;
    const hidden = [
      ['client_id', p.client_id],
      ['redirect_uri', p.redirect_uri],
      ['response_type', p.response_type || 'code'],
      ...(p.state !== undefined ? [['state', p.state]] : []),
      ['code_challenge', p.code_challenge],
      ['code_challenge_method', p.code_challenge_method || 'S256'],
      ['scope', p.scope],
      ['resource', p.resource],
    ]
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
      .join('\n        ');

    const errorBlock = error
      ? `\n      <div class="alert alert-error" role="alert">${escapeHtml(error)}</div>`
      : '';

    const signedInBlock = signedInUser
      ? `\n      <p class="oauth-signed-in">SIGNED IN AS <strong>${escapeHtml(signedInUser.email)}</strong></p>`
      : '';

    const credentialsBlock = signedInUser
      ? ''
      : `
        <div class="field">
          <label for="oauth-email">EMAIL</label>
          <input id="oauth-email" class="input" type="email" name="email" autocomplete="username" autocapitalize="off" spellcheck="false" required>
        </div>
        <div class="field">
          <label for="oauth-password">PASSWORD</label>
          <input id="oauth-password" class="input" type="password" name="password" autocomplete="current-password" required>
          <p class="help">SIGN IN WITH YOUR ZLAMBDA ACCOUNT TO AUTHORIZE THIS CLIENT.</p>
        </div>`;

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>AUTHORIZE MCP ACCESS · ZLAMBDA</title>
<link rel="stylesheet" href="/ui/styles.css">
</head>
<body>
<div class="login-screen">
  <div class="login-wrap oauth-wrap">
    <div class="login-brand">
      <span class="logo">ZLAMBDA</span>
      <span class="login-brand-sub">OAUTH CONSENT // MCP ACCESS</span>
    </div>
    <section class="panel login-panel" aria-labelledby="oauth-title">
      <h1 id="oauth-title">AUTHORIZE MCP ACCESS</h1>
      <p class="oauth-warning" role="note">WARNING: APPROVING ALLOWS THIS CLIENT TO DEPLOY, DELETE, AND MANAGE SERVICES VIA MCP WITH FULL ACCOUNT ACCESS.</p>
      <dl class="oauth-meta">
        <dt>CLIENT</dt>
        <dd>${escapeHtml(clientName)}</dd>
        <dt>REDIRECT URI</dt>
        <dd>${escapeHtml(p.redirect_uri ?? '')}</dd>
        <dt>SCOPE</dt>
        <dd>${escapeHtml(p.scope ?? '')}</dd>
        <dt>RESOURCE</dt>
        <dd>${escapeHtml(p.resource ?? '')}</dd>
      </dl>${signedInBlock}${errorBlock}
      <form class="login-form" method="post" action="/oauth/authorize">
        ${hidden}${credentialsBlock}
        <div class="oauth-actions">
          <button type="submit" name="decision" value="approve" class="btn btn-primary">AUTHORIZE</button>
          <button type="submit" name="decision" value="deny" class="btn btn-secondary" formnovalidate>DENY</button>
        </div>
      </form>
    </section>
    <p class="login-foot">ZLAMBDA // DYNAMIC RELEASE GATEWAY · MCP: /mcp</p>
  </div>
</div>
</body>
</html>
`;
  }

  renderErrorPage(message) {
    return errorPageHtml(message);
  }

  decideAuthorization(rawParams, { user = null } = {}) {
    const params = isPlainObject(rawParams) ? rawParams : {};
    const validation = this.validateAuthorizationRequest(params);
    if (validation.kind !== 'consent') return validation;

    const decision = typeof params.decision === 'string' ? params.decision : '';
    if (decision === 'deny') {
      return {
        kind: 'redirect',
        status: 302,
        location: this._errorRedirect(
          validation.params.redirect_uri,
          'access_denied',
          'The resource owner denied the request',
          validation.params.state,
        ),
      };
    }
    if (decision !== 'approve') {
      return {
        kind: 'consent',
        status: 400,
        html: this.renderConsentPage(validation, {
          user,
          error: 'INVALID DECISION — CHOOSE AUTHORIZE OR DENY',
        }),
      };
    }

    if (!user || typeof user.email !== 'string' || user.email === '') {
      return { kind: 'login_required' };
    }

    const client = validation.client;
    const p = validation.params;
    const iat = this._nowSec();
    const exp = iat + this.codeTtlSec;
    const code = this._sign({
      typ: 'code',
      jti: crypto.randomUUID(),
      cid: client.cid,
      redirect_uri: p.redirect_uri,
      code_challenge: p.code_challenge,
      scope: p.scope,
      aud: p.resource,
      sub: user.email,
      iat,
      exp,
    });

    return {
      kind: 'redirect',
      status: 302,
      location: this._redirectWith(p.redirect_uri, {
        code,
        state: p.state,
        iss: this.issuer,
      }),
    };
  }

  /* ---------------- token endpoint ---------------- */

  _issueTokens({ cid, scope, aud, sub }) {
    const iat = this._nowSec();
    const accessExp = iat + this.accessTtlSec;
    const refreshExp = iat + this.refreshTtlSec;
    const accessToken = this._sign({
      typ: 'at',
      jti: crypto.randomUUID(),
      cid,
      scope,
      aud,
      sub,
      iat,
      exp: accessExp,
    });
    const refreshToken = this._sign({
      typ: 'rt',
      jti: crypto.randomUUID(),
      cid,
      scope,
      aud,
      sub,
      iat,
      exp: refreshExp,
    });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.accessTtlSec,
      refresh_token: refreshToken,
      scope,
    };
  }

  exchangeToken(rawParams) {
    const params = isPlainObject(rawParams) ? rawParams : {};
    const str = (key) => (typeof params[key] === 'string' ? params[key] : undefined);

    const grantType = str('grant_type');
    if (grantType === undefined || grantType === '') {
      throw new OAuthError(400, 'invalid_request', 'grant_type is required');
    }
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
      throw new OAuthError(400, 'unsupported_grant_type', 'Unsupported grant_type');
    }

    const client = this._authenticateClient(params);

    if (grantType === 'authorization_code') {
      const codeRaw = str('code');
      if (!codeRaw) throw new OAuthError(400, 'invalid_request', 'code is required');
      const redirectUri = str('redirect_uri');
      if (redirectUri === undefined || redirectUri === '') {
        throw new OAuthError(400, 'invalid_request', 'redirect_uri is required');
      }
      const verifier = str('code_verifier');
      if (verifier === undefined || verifier === '') {
        throw new OAuthError(400, 'invalid_request', 'code_verifier is required');
      }

      const code = this._verify(codeRaw, 'code');
      if (!code || typeof code.jti !== 'string' || typeof code.cid !== 'string' || typeof code.redirect_uri !== 'string'
        || typeof code.code_challenge !== 'string' || typeof code.scope !== 'string' || typeof code.aud !== 'string'
        || typeof code.sub !== 'string' || code.sub === '') {
        throw new OAuthError(400, 'invalid_grant', 'Authorization code is invalid or expired');
      }
      if (code.cid !== client.cid || code.redirect_uri !== redirectUri) {
        throw new OAuthError(400, 'invalid_grant', 'Authorization code is invalid or expired');
      }
      if (code.aud !== this.resource || code.scope !== this.scope) {
        throw new OAuthError(400, 'invalid_grant', 'Authorization code is invalid or expired');
      }
      const resource = str('resource');
      if (resource !== undefined && resource !== '' && resource !== code.aud) {
        throw new OAuthError(400, 'invalid_target', 'resource does not match the authorization request');
      }
      if (verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9._~-]+$/.test(verifier)) {
        throw new OAuthError(400, 'invalid_grant', 'Invalid code_verifier');
      }
      const computed = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
      if (!safeEqualStrings(computed, code.code_challenge)) {
        throw new OAuthError(400, 'invalid_grant', 'Invalid code_verifier');
      }
      if (!this._consume(code.jti, code.exp * 1000)) {
        throw new OAuthError(400, 'invalid_grant', 'Authorization code has already been used');
      }
      return this._issueTokens({ cid: client.cid, scope: code.scope, aud: code.aud, sub: code.sub });
    }

    // refresh_token
    const refreshRaw = str('refresh_token');
    if (!refreshRaw) throw new OAuthError(400, 'invalid_request', 'refresh_token is required');
    const rt = this._verify(refreshRaw, 'rt');
    if (!rt || typeof rt.jti !== 'string' || typeof rt.cid !== 'string' || typeof rt.scope !== 'string'
      || typeof rt.aud !== 'string' || typeof rt.sub !== 'string' || rt.sub === '') {
      throw new OAuthError(400, 'invalid_grant', 'Refresh token is invalid or expired');
    }
    if (rt.cid !== client.cid) {
      throw new OAuthError(400, 'invalid_grant', 'Refresh token is invalid or expired');
    }
    if (rt.aud !== this.resource) {
      throw new OAuthError(400, 'invalid_grant', 'Refresh token is invalid or expired');
    }
    const resource = str('resource');
    if (resource !== undefined && resource !== '' && resource !== rt.aud) {
      throw new OAuthError(400, 'invalid_target', 'resource does not match the original grant');
    }

    const granted = splitScope(rt.scope);
    if (granted.length === 0 || granted.some((s) => s !== this.scope)) {
      throw new OAuthError(400, 'invalid_grant', 'Refresh token is invalid or expired');
    }
    let scope = rt.scope;
    const rawScope = params.scope;
    if (rawScope !== undefined) {
      if (typeof rawScope !== 'string' || rawScope.trim() === '') {
        throw new OAuthError(400, 'invalid_scope', 'Requested scope must not be empty');
      }
      const requested = splitScope(rawScope);
      if (requested.length === 0 || requested.some((s) => s !== this.scope)) {
        throw new OAuthError(400, 'invalid_scope', 'Requested scope exceeds the originally granted scope');
      }
      scope = this.scope;
    }
    if (!this._consume(rt.jti, rt.exp * 1000)) {
      throw new OAuthError(400, 'invalid_grant', 'Refresh token has already been used');
    }
    return this._issueTokens({ cid: client.cid, scope, aud: rt.aud, sub: rt.sub });
  }

  /* ---------------- access token authentication ---------------- */

  authenticate(authorizationHeader) {
    if (typeof authorizationHeader !== 'string' || authorizationHeader.trim() === '') {
      return { ok: false, reason: 'missing', description: 'Missing Bearer access token' };
    }
    const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authorizationHeader.trim());
    if (!match) {
      return { ok: false, reason: 'invalid', description: 'Authorization header must use the Bearer scheme' };
    }
    const token = match[1];
    const payload = this._verify(token, 'at');
    if (!payload) {
      return { ok: false, reason: 'invalid', description: 'Invalid or expired access token' };
    }
    if (payload.aud !== this.resource || typeof payload.sub !== 'string' || payload.sub === '') {
      return { ok: false, reason: 'invalid', description: 'Invalid or expired access token' };
    }
    const scopes = splitScope(payload.scope);
    if (!scopes.includes(this.scope)) {
      return {
        ok: false,
        reason: 'insufficient_scope',
        description: `Access token does not include the ${this.scope} scope`,
      };
    }
    return { ok: true, claims: payload };
  }
}
