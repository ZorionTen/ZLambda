import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { OAuthService, OAuthError } from '../src/oauth.js';

const CONFIG = {
  publicUrl: 'https://z.test',
  oauthSecret: 'test-oauth-secret-0123456789',
};

const TEST_USER = { id: '42', email: 'admin@example.com' };

const quietLogger = { log() {}, error() {}, warn() {} };

function makeService(overrides = {}) {
  let nowMs = 1_800_000_000_000;
  const state = { nowMs };
  const service = new OAuthService({
    config: { ...CONFIG, ...overrides.config },
    logger: quietLogger,
    now: () => state.nowMs,
    ...overrides.options,
  });
  return {
    service,
    state,
    advanceMs(ms) {
      state.nowMs += ms;
      return state.nowMs;
    },
  };
}

function pkce(verifier = crypto.randomBytes(32).toString('base64url')) {
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function decodePayload(token) {
  const [body] = String(token).split('.');
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
}

function isOAuthError(status, error) {
  return (err) => {
    assert.ok(err instanceof OAuthError, `expected OAuthError, got ${err}`);
    assert.equal(err.statusCode, status);
    if (error !== undefined) assert.equal(err.error, error);
    return true;
  };
}

function registerPublic(service, redirectUri = 'https://client.test/callback', ip = '203.0.113.1') {
  return service.registerClient(
    {
      client_name: 'Test Client',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    },
    { ip },
  );
}

function validAuthorizeParams(client, redirectUri, extra = {}) {
  const { challenge } = pkce(extra.verifier);
  return {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope: 'mcp:deploy',
    state: 'state-123',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: 'https://z.test/mcp',
    ...extra,
  };
}

function approveAndGetCode(service, client, redirectUri, extra = {}, user = TEST_USER) {
  const verifier = extra.verifier || crypto.randomBytes(32).toString('base64url');
  const params = {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope: 'mcp:deploy',
    state: 'state-123',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: 'https://z.test/mcp',
    ...extra,
  };
  const validation = service.validateAuthorizationRequest(params);
  assert.equal(validation.kind, 'consent');
  const decision = service.decideAuthorization({
    ...params,
    decision: 'approve',
  }, { user });
  assert.equal(decision.kind, 'redirect');
  const location = new URL(decision.location);
  return {
    verifier,
    code: location.searchParams.get('code'),
    location,
    params,
  };
}

test('metadata endpoints describe resource and authorization server', () => {
  const { service } = makeService();
  assert.deepEqual(service.protectedResourceMetadata(), {
    resource: 'https://z.test/mcp',
    authorization_servers: ['https://z.test'],
    scopes_supported: ['mcp:deploy'],
    bearer_methods_supported: ['header'],
    resource_name: 'ZLambda MCP',
  });
  assert.deepEqual(service.authorizationServerMetadata(), {
    issuer: 'https://z.test',
    authorization_endpoint: 'https://z.test/oauth/authorize',
    token_endpoint: 'https://z.test/oauth/token',
    registration_endpoint: 'https://z.test/oauth/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    scopes_supported: ['mcp:deploy'],
    authorization_response_iss_parameter_supported: true,
  });
});

test('DCR registers public and confidential clients without leaking secrets', () => {
  const { service } = makeService();
  const pub = registerPublic(service, 'https://client.test/callback', '198.51.100.1');
  assert.equal(pub.status, 201);
  assert.equal(pub.body.client_name, 'Test Client');
  assert.equal(pub.body.token_endpoint_auth_method, 'none');
  assert.equal(pub.body.scope, 'mcp:deploy');
  assert.deepEqual(pub.body.redirect_uris, ['https://client.test/callback']);
  assert.deepEqual(pub.body.grant_types, ['authorization_code', 'refresh_token']);
  assert.deepEqual(pub.body.response_types, ['code']);
  assert.equal(typeof pub.body.client_id_issued_at, 'number');
  assert.equal('client_secret' in pub.body, false);
  const pubPayload = decodePayload(pub.body.client_id);
  assert.equal(pubPayload.typ, 'client');
  assert.equal(pubPayload.auth_method, 'none');
  assert.equal('secret_hash' in pubPayload, false);

  const conf = service.registerClient(
    {
      client_name: '  Confidential Agent  ',
      redirect_uris: ['http://127.0.0.1:9/cb', 'http://[::1]:8080/cb', 'http://localhost:3000/cb'],
      token_endpoint_auth_method: 'client_secret_post',
      scope: 'ignored',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    },
    { ip: '198.51.100.2' },
  );
  assert.equal(conf.status, 201);
  assert.equal(conf.body.client_name, 'Confidential Agent');
  assert.equal(conf.body.token_endpoint_auth_method, 'client_secret_post');
  assert.equal(conf.body.client_secret_expires_at, 0);
  assert.equal(typeof conf.body.client_secret, 'string');
  assert.ok(conf.body.client_secret.length >= 43);
  assert.equal(conf.body.scope, 'mcp:deploy');
  const payload = decodePayload(conf.body.client_id);
  const expectedHash = crypto.createHash('sha256').update(conf.body.client_secret).digest('hex');
  assert.equal(payload.secret_hash, expectedHash);
  assert.equal(JSON.stringify(payload).includes(conf.body.client_secret), false);
  assert.equal('client_secret' in payload, false);
  assert.equal(JSON.stringify(payload).includes('Confidential Agent'), true);

  const defaults = service.registerClient({ redirect_uris: ['https://a.test/cb'] }, { ip: '198.51.100.3' });
  assert.equal(defaults.body.client_name, 'MCP client');
});

test('DCR rejects invalid metadata and redirect URIs', () => {
  const { service } = makeService();
  let ipSeq = 0;
  const nextIp = () => `198.51.100.${100 + (ipSeq += 1)}`;
  const badRedirects = [
    {},
    { redirect_uris: 'https://a.test/cb' },
    { redirect_uris: [] },
    { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.test/cb${i}`) },
    { redirect_uris: ['http://example.com/cb'] },
    { redirect_uris: ['https://example.com/cb#frag'] },
    { redirect_uris: ['https://example.com/cb#'] },
    { redirect_uris: ['https://user:pass@example.com/cb'] },
    { redirect_uris: ['not a url'] },
    { redirect_uris: ['ftp://example.com/cb'] },
    { redirect_uris: [`https://a.test/${'a'.repeat(510)}`] },
    { redirect_uris: ['https://example.com/cb', 42] },
  ];
  for (const body of badRedirects) {
    assert.throws(
      () => service.registerClient(body, { ip: nextIp() }),
      (err) => err instanceof OAuthError && err.statusCode === 400 && ['invalid_redirect_uri', 'invalid_client_metadata'].includes(err.error),
      JSON.stringify(body).slice(0, 80),
    );
  }

  const okCases = [
    { redirect_uris: ['http://localhost:8080/cb'] },
    { redirect_uris: ['http://127.0.0.1:9/cb'] },
    { redirect_uris: ['http://[::1]:3000/cb'] },
    { redirect_uris: ['https://example.com/cb?x=1'] },
  ];
  for (const body of okCases) {
    assert.equal(service.registerClient(body, { ip: nextIp() }).status, 201);
  }

  const metadataBad = [
    { redirect_uris: ['https://a.test/cb'], token_endpoint_auth_method: 'client_secret_basic' },
    { redirect_uris: ['https://a.test/cb'], grant_types: ['refresh_token'] },
    { redirect_uris: ['https://a.test/cb'], grant_types: ['password'] },
    { redirect_uris: ['https://a.test/cb'], grant_types: [] },
    { redirect_uris: ['https://a.test/cb'], response_types: ['token'] },
    { redirect_uris: ['https://a.test/cb'], response_types: [] },
    { redirect_uris: ['https://a.test/cb'], client_name: 'x'.repeat(101) },
    { redirect_uris: ['https://a.test/cb'], client_name: 123 },
  ];
  for (const body of metadataBad) {
    assert.throws(
      () => service.registerClient(body, { ip: nextIp() }),
      isOAuthError(400, 'invalid_client_metadata'),
      JSON.stringify(body),
    );
  }

  assert.throws(() => service.registerClient(null, { ip: nextIp() }), isOAuthError(400, 'invalid_client_metadata'));
  assert.throws(() => service.registerClient([], { ip: nextIp() }), isOAuthError(400, 'invalid_client_metadata'));

  const manyBytes = Array.from({ length: 10 }, (_, i) => `https://a.test/${String(i)}/${'b'.repeat(460)}`);
  assert.throws(
    () => service.registerClient({ redirect_uris: manyBytes }, { ip: nextIp() }),
    (err) => err instanceof OAuthError && err.statusCode === 400 && err.error === 'invalid_client_metadata' && /too large/i.test(err.errorDescription),
  );
});

test('DCR rate limits registrations per IP', () => {
  const { service } = makeService();
  const ip = '192.0.2.55';
  for (let i = 0; i < 20; i += 1) {
    const res = service.registerClient({ redirect_uris: [`https://a.test/cb${i}`] }, { ip });
    assert.equal(res.status, 201);
  }
  let caught;
  try {
    service.registerClient({ redirect_uris: ['https://a.test/cb-over'] }, { ip });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof OAuthError);
  assert.equal(caught.statusCode, 429);
  assert.equal(caught.error, 'too_many_requests');
  assert.equal(caught.headers['Retry-After'], '60');
  // A different IP is unaffected.
  assert.equal(service.registerClient({ redirect_uris: ['https://a.test/cb'] }, { ip: '192.0.2.56' }).status, 201);
});

test('authorization request validation rejects bad client and redirect with HTML errors', () => {
  const { service } = makeService();
  const client = registerPublic(service, 'https://client.test/callback', '203.0.113.2').body;
  const { challenge } = pkce();
  const base = {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: 'https://client.test/callback',
    scope: 'mcp:deploy',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  };

  const badClient = service.validateAuthorizationRequest({ ...base, client_id: 'nope' });
  assert.equal(badClient.kind, 'html_error');
  assert.equal(badClient.status, 400);
  assert.equal('location' in badClient, false);
  assert.match(badClient.message, /client_id/);

  const missingRedirect = service.validateAuthorizationRequest({ ...base, redirect_uri: undefined });
  assert.equal(missingRedirect.kind, 'html_error');
  assert.equal(missingRedirect.status, 400);

  const unregistered = service.validateAuthorizationRequest({ ...base, redirect_uri: 'https://evil.test/callback' });
  assert.equal(unregistered.kind, 'html_error');
  assert.equal(unregistered.status, 400);
  assert.equal('location' in unregistered, false);
  assert.match(unregistered.message, /redirect_uri/);
});

test('authorization request validation issues redirect errors for bad protocol params', () => {
  const { service } = makeService();
  const redirectUri = 'https://client.test/callback';
  const client = registerPublic(service, redirectUri, '203.0.113.3').body;
  const checkError = (params, expectedError) => {
    const res = service.validateAuthorizationRequest(params);
    assert.equal(res.kind, 'redirect', `expected redirect for ${JSON.stringify(params)}`);
    const location = new URL(res.location);
    assert.equal(`${location.origin}${location.pathname}`, redirectUri);
    assert.equal(location.searchParams.get('error'), expectedError);
    assert.equal(location.searchParams.get('iss'), 'https://z.test');
    assert.equal(location.searchParams.get('state'), 'st-9');
    assert.equal(location.searchParams.has('code'), false);
  };
  const base = validAuthorizeParams(client, redirectUri, { state: 'st-9' });

  checkError({ ...base, response_type: 'token' }, 'unsupported_response_type');
  checkError({ ...base, response_type: undefined }, 'unsupported_response_type');
  checkError({ ...base, code_challenge: undefined }, 'invalid_request');
  checkError({ ...base, code_challenge: 'short' }, 'invalid_request');
  checkError({ ...base, code_challenge: 'a'.repeat(43) + '!' }, 'invalid_request');
  checkError({ ...base, code_challenge_method: 'plain' }, 'invalid_request');
  checkError({ ...base, code_challenge_method: undefined }, 'invalid_request');
  checkError({ ...base, scope: 'mcp:deploy admin' }, 'invalid_scope');
  checkError({ ...base, scope: 'wrong' }, 'invalid_scope');
  checkError({ ...base, resource: 'https://other.test/mcp' }, 'invalid_target');

  const missingScope = service.validateAuthorizationRequest({ ...base, scope: undefined });
  assert.equal(missingScope.kind, 'consent');
  assert.equal(missingScope.params.scope, 'mcp:deploy');
  const emptyScope = service.validateAuthorizationRequest({ ...base, scope: '   ' });
  assert.equal(emptyScope.kind, 'consent');
  assert.equal(emptyScope.params.scope, 'mcp:deploy');

  const missingResource = service.validateAuthorizationRequest({ ...base, resource: undefined });
  assert.equal(missingResource.kind, 'consent');
  assert.equal(missingResource.params.resource, 'https://z.test/mcp');

  const ok = service.validateAuthorizationRequest(base);
  assert.equal(ok.kind, 'consent');
  assert.equal(ok.client.cid, decodePayload(client.client_id).cid);
  assert.deepEqual(ok.params, {
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    state: 'st-9',
    code_challenge: base.code_challenge,
    code_challenge_method: 'S256',
    scope: 'mcp:deploy',
    resource: 'https://z.test/mcp',
  });
});

test('consent page shows client details, escapes HTML, and handles decisions', () => {
  const { service } = makeService();
  const redirectUri = 'https://client.test/callback?a=1&b=2';
  const client = service.registerClient(
    {
      client_name: '<script>alert("x")</script> & Co',
      redirect_uris: [redirectUri],
    },
    { ip: '203.0.113.4' },
  ).body;
  const { challenge } = pkce();
  const params = {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope: 'mcp:deploy',
    state: 'st-1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: 'https://z.test/mcp',
  };
  const validation = service.validateAuthorizationRequest(params);
  assert.equal(validation.kind, 'consent');

  // Signed-out consent page: login fields, no admin secret field.
  const html = service.renderConsentPage(validation);
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Co'));
  assert.equal(html.includes('<script>'), false);
  assert.ok(html.includes('https://client.test/callback?a=1&amp;b=2'));
  assert.ok(html.includes('mcp:deploy'));
  assert.ok(html.includes('https://z.test/mcp'));
  assert.ok(html.includes('method="post" action="/oauth/authorize"'));
  assert.ok(html.includes('name="email"'));
  assert.ok(html.includes('type="email"'));
  assert.ok(html.includes('autocomplete="username"'));
  assert.ok(html.includes('name="password"'));
  assert.ok(html.includes('type="password"'));
  assert.ok(html.includes('autocomplete="current-password"'));
  assert.equal(html.includes('admin_secret'), false);
  assert.equal(/admin[_ ]?secret/i.test(html), false);
  assert.ok(html.includes('name="decision" value="approve"'));
  assert.ok(html.includes('AUTHORIZE'));
  assert.ok(html.includes('name="decision" value="deny"'));
  assert.match(html, /name="decision" value="deny"[^>]*formnovalidate/);
  assert.ok(html.includes('DENY'));
  assert.ok(html.includes('/ui/styles.css'));
  assert.ok(html.includes(`name="code_challenge" value="${challenge}"`));
  assert.ok(html.includes('name="state" value="st-1"'));
  assert.ok(html.includes('name="resource" value="https://z.test/mcp"'));
  assert.equal(/\sstyle=/.test(html), false);
  assert.equal(/<style/i.test(html), false);
  assert.ok(/deploy/i.test(html) && /delete/i.test(html) && /MCP/.test(html));

  // Signed-in consent page: shows email, no credential fields.
  const signedInHtml = service.renderConsentPage(validation, { user: TEST_USER });
  assert.ok(signedInHtml.includes('SIGNED IN AS'));
  assert.ok(signedInHtml.includes('admin@example.com'));
  assert.equal(signedInHtml.includes('name="email"'), false);
  assert.equal(signedInHtml.includes('name="password"'), false);
  assert.equal(signedInHtml.includes('name="admin_secret"'), false);
  assert.ok(signedInHtml.includes('name="decision" value="approve"'));
  assert.ok(signedInHtml.includes('name="decision" value="deny"'));

  // Signed-in email is HTML-escaped.
  const escapedUserHtml = service.renderConsentPage(validation, { user: { id: 'x', email: '<b>u</b>@example.com' } });
  assert.ok(escapedUserHtml.includes('&lt;b&gt;u&lt;/b&gt;@example.com'));
  assert.equal(escapedUserHtml.includes('<b>u</b>'), false);

  // Deny works without a signed-in user.
  const denied = service.decideAuthorization({ ...params, decision: 'deny' });
  assert.equal(denied.kind, 'redirect');
  const deniedLoc = new URL(denied.location);
  assert.equal(deniedLoc.searchParams.get('error'), 'access_denied');
  assert.equal(deniedLoc.searchParams.get('state'), 'st-1');
  assert.equal(deniedLoc.searchParams.get('iss'), 'https://z.test');

  // Approve without a signed-in user requires login.
  const loginRequired = service.decideAuthorization({ ...params, decision: 'approve' });
  assert.equal(loginRequired.kind, 'login_required');
  const loginRequiredWithEmpty = service.decideAuthorization({ ...params, decision: 'approve' }, { user: { id: '1', email: '' } });
  assert.equal(loginRequiredWithEmpty.kind, 'login_required');

  const badDecision = service.decideAuthorization({ ...params, decision: 'maybe' }, { user: TEST_USER });
  assert.equal(badDecision.kind, 'consent');
  assert.equal(badDecision.status, 400);
  assert.ok(badDecision.html.includes('admin@example.com'));

  const badDecisionAnon = service.decideAuthorization({ ...params, decision: 'maybe' });
  assert.equal(badDecisionAnon.kind, 'consent');
  assert.equal(badDecisionAnon.status, 400);
  assert.ok(badDecisionAnon.html.includes('name="email"'));

  const badClient = service.decideAuthorization({ ...params, client_id: 'bogus', decision: 'approve' }, { user: TEST_USER });
  assert.equal(badClient.kind, 'html_error');
  assert.equal(badClient.status, 400);

  const approved = service.decideAuthorization({ ...params, decision: 'approve' }, { user: TEST_USER });
  assert.equal(approved.kind, 'redirect');
  const loc = new URL(approved.location);
  assert.equal(`${loc.origin}${loc.pathname}`, 'https://client.test/callback');
  assert.equal(loc.searchParams.get('a'), '1');
  assert.equal(loc.searchParams.get('b'), '2');
  assert.equal(loc.searchParams.get('state'), 'st-1');
  assert.equal(loc.searchParams.get('iss'), 'https://z.test');
  const code = loc.searchParams.get('code');
  assert.equal(typeof code, 'string');
  const payload = decodePayload(code);
  assert.equal(payload.typ, 'code');
  assert.equal(payload.sub, 'admin@example.com');
  assert.equal(payload.aud, 'https://z.test/mcp');
  assert.equal(payload.scope, 'mcp:deploy');
  assert.equal(payload.exp - payload.iat, 300);
  assert.equal(payload.redirect_uri, redirectUri);
  assert.equal(payload.code_challenge, challenge);
});

test('authorization code exchange enforces PKCE, client, redirect, resource and single use', () => {
  const { service } = makeService();
  const redirectUri = 'https://client.test/callback';
  const client = registerPublic(service, redirectUri, '203.0.113.5').body;
  const other = registerPublic(service, 'https://other.test/callback', '203.0.113.6').body;
  const { verifier, code } = approveAndGetCode(service, client, redirectUri);

  const base = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: client.client_id,
  };

  assert.throws(() => service.exchangeToken({ ...base, grant_type: 'weird' }), isOAuthError(400, 'unsupported_grant_type'));
  assert.throws(() => service.exchangeToken({ ...base, grant_type: undefined }), isOAuthError(400, 'invalid_request'));
  assert.throws(() => service.exchangeToken({ ...base }), isOAuthError(400, 'invalid_request'));
  assert.throws(
    () => service.exchangeToken({ ...base, client_id: 'not-a-valid-client', code_verifier: verifier }),
    isOAuthError(401, 'invalid_client'),
  );
  assert.throws(
    () => service.exchangeToken({ ...base, client_id: other.client_id, code_verifier: verifier }),
    isOAuthError(400, 'invalid_grant'),
  );
  assert.throws(
    () => service.exchangeToken({ ...base, redirect_uri: 'https://client.test/other', code_verifier: verifier }),
    isOAuthError(400, 'invalid_grant'),
  );
  assert.throws(
    () => service.exchangeToken({ ...base, code_verifier: pkce().verifier }),
    isOAuthError(400, 'invalid_grant'),
  );
  assert.throws(
    () => service.exchangeToken({ ...base, code_verifier: 'short' }),
    isOAuthError(400, 'invalid_grant'),
  );
  assert.throws(
    () => service.exchangeToken({ ...base, code_verifier: verifier, resource: 'https://evil.test/mcp' }),
    isOAuthError(400, 'invalid_target'),
  );

  const tokens = service.exchangeToken({ ...base, code_verifier: verifier });
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 3600);
  assert.equal(tokens.scope, 'mcp:deploy');
  assert.equal(typeof tokens.access_token, 'string');
  assert.equal(typeof tokens.refresh_token, 'string');

  const at = decodePayload(tokens.access_token);
  assert.equal(at.typ, 'at');
  assert.equal(at.aud, 'https://z.test/mcp');
  assert.equal(at.scope, 'mcp:deploy');
  assert.equal(at.sub, 'admin@example.com');
  assert.equal(at.exp - at.iat, 3600);
  const rt = decodePayload(tokens.refresh_token);
  assert.equal(rt.typ, 'rt');
  assert.equal(rt.aud, 'https://z.test/mcp');
  assert.equal(rt.sub, 'admin@example.com');
  assert.equal(rt.exp - rt.iat, 30 * 24 * 60 * 60);
  assert.notEqual(rt.jti, at.jti);

  // Replay of the code fails.
  assert.throws(
    () => service.exchangeToken({ ...base, code_verifier: verifier }),
    isOAuthError(400, 'invalid_grant'),
  );
});

test('authorization code expires and wrong signed tokens are rejected', () => {
  const { service, advanceMs } = makeService();
  const redirectUri = 'https://client.test/callback';
  const client = registerPublic(service, redirectUri, '203.0.113.7').body;
  const { verifier, code } = approveAndGetCode(service, client, redirectUri);
  advanceMs(301 * 1000);
  assert.throws(
    () => service.exchangeToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
    }),
    isOAuthError(400, 'invalid_grant'),
  );

  // Tampered token.
  const { service: s2 } = makeService();
  const c2 = registerPublic(s2, redirectUri, '203.0.113.8').body;
  const ok = approveAndGetCode(s2, c2, redirectUri);
  assert.throws(
    () => s2.exchangeToken({
      grant_type: 'authorization_code',
      code: `${ok.code.slice(0, -2)}xx`,
      redirect_uri: redirectUri,
      client_id: c2.client_id,
      code_verifier: ok.verifier,
    }),
    isOAuthError(400, 'invalid_grant'),
  );
  // A code signed with a different key must fail.
  const other = new OAuthService({
    config: { ...CONFIG, oauthSecret: 'different-secret' },
    logger: quietLogger,
  });
  const otherClient = other.registerClient(
    { client_name: 'Other', redirect_uris: [redirectUri] },
    { ip: '203.0.113.99' },
  ).body;
  const foreign = approveAndGetCode(other, otherClient, redirectUri);
  assert.throws(
    () => s2.exchangeToken({
      grant_type: 'authorization_code',
      code: foreign.code,
      redirect_uri: redirectUri,
      client_id: c2.client_id,
      code_verifier: foreign.verifier,
    }),
    isOAuthError(400, 'invalid_grant'),
  );
});

test('confidential clients must present client_secret at token endpoint', () => {
  const { service } = makeService();
  const redirectUri = 'https://conf.test/cb';
  const conf = service.registerClient(
    {
      client_name: 'Conf',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'client_secret_post',
    },
    { ip: '203.0.113.9' },
  ).body;
  const { verifier, code } = approveAndGetCode(service, conf, redirectUri);
  const base = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: conf.client_id,
    code_verifier: verifier,
  };
  assert.throws(() => service.exchangeToken(base), isOAuthError(401, 'invalid_client'));
  assert.throws(
    () => service.exchangeToken({ ...base, client_secret: `${conf.client_secret}x` }),
    isOAuthError(401, 'invalid_client'),
  );
  // Wrong secret does not consume the code.
  const tokens = service.exchangeToken({ ...base, client_secret: conf.client_secret });
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(decodePayload(tokens.access_token).sub, 'admin@example.com');
});

test('refresh tokens rotate, reject replay, expiry and scope broadening', () => {
  const { service, advanceMs } = makeService();
  const redirectUri = 'https://client.test/callback';
  const client = registerPublic(service, redirectUri, '203.0.113.10').body;
  const { verifier, code } = approveAndGetCode(service, client, redirectUri);
  const first = service.exchangeToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: client.client_id,
    code_verifier: verifier,
  });

  assert.throws(
    () => service.exchangeToken({ grant_type: 'refresh_token', refresh_token: 'garbage', client_id: client.client_id }),
    isOAuthError(400, 'invalid_grant'),
  );
  assert.throws(
    () => service.exchangeToken({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: client.client_id,
      resource: 'https://other.test/mcp',
    }),
    isOAuthError(400, 'invalid_target'),
  );
  assert.throws(
    () => service.exchangeToken({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: client.client_id,
      scope: 'mcp:deploy admin',
    }),
    isOAuthError(400, 'invalid_scope'),
  );
  assert.throws(
    () => service.exchangeToken({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: client.client_id,
      scope: '',
    }),
    isOAuthError(400, 'invalid_scope'),
  );

  const second = service.exchangeToken({
    grant_type: 'refresh_token',
    refresh_token: first.refresh_token,
    client_id: client.client_id,
    scope: 'mcp:deploy',
  });
  assert.equal(second.token_type, 'Bearer');
  assert.equal(second.scope, 'mcp:deploy');
  assert.notEqual(second.access_token, first.access_token);
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.equal(decodePayload(second.access_token).sub, 'admin@example.com');
  assert.equal(decodePayload(second.refresh_token).sub, 'admin@example.com');
  assert.equal(service.authenticate(`Bearer ${second.access_token}`).ok, true);
  assert.equal(service.authenticate(`Bearer ${first.access_token}`).ok, true);

  // Old refresh token replay fails.
  assert.throws(
    () => service.exchangeToken({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: client.client_id,
    }),
    isOAuthError(400, 'invalid_grant'),
  );

  // Wrong client cannot use the new refresh token.
  const other = registerPublic(service, 'https://other.test/cb', '203.0.113.11').body;
  assert.throws(
    () => service.exchangeToken({
      grant_type: 'refresh_token',
      refresh_token: second.refresh_token,
      client_id: other.client_id,
    }),
    isOAuthError(400, 'invalid_grant'),
  );

  // Refresh token expiry.
  advanceMs(30 * 24 * 60 * 60 * 1000 + 1000);
  assert.throws(
    () => service.exchangeToken({
      grant_type: 'refresh_token',
      refresh_token: second.refresh_token,
      client_id: client.client_id,
    }),
    isOAuthError(400, 'invalid_grant'),
  );
});

test('access token authentication distinguishes missing, invalid and insufficient scope', () => {
  const { service, advanceMs } = makeService();
  const redirectUri = 'https://client.test/callback';
  const client = registerPublic(service, redirectUri, '203.0.113.12').body;
  const { verifier, code } = approveAndGetCode(service, client, redirectUri);
  const tokens = service.exchangeToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: client.client_id,
    code_verifier: verifier,
  });

  const ok = service.authenticate(`Bearer ${tokens.access_token}`);
  assert.equal(ok.ok, true);
  assert.equal(ok.claims.aud, 'https://z.test/mcp');
  assert.equal(ok.claims.scope, 'mcp:deploy');
  assert.equal(ok.claims.sub, 'admin@example.com');
  assert.equal(service.authenticate(`bearer ${tokens.access_token}`).ok, true);

  assert.deepEqual(
    { ok: service.authenticate(undefined).ok, reason: service.authenticate(undefined).reason },
    { ok: false, reason: 'missing' },
  );
  assert.equal(service.authenticate('').reason, 'missing');
  assert.equal(service.authenticate('Basic abc').reason, 'invalid');
  assert.equal(service.authenticate('Bearer nope.nope').reason, 'invalid');
  assert.equal(service.authenticate(`Bearer ${tokens.refresh_token}`).reason, 'invalid');

  const nowSec = Math.floor(service.now() / 1000);
  const wrongScope = service._sign({
    typ: 'at',
    jti: crypto.randomUUID(),
    cid: decodePayload(client.client_id).cid,
    scope: 'other',
    aud: service.resource,
    sub: 'someone@example.com',
    iat: nowSec,
    exp: nowSec + 3600,
  });
  const insufficient = service.authenticate(`Bearer ${wrongScope}`);
  assert.equal(insufficient.ok, false);
  assert.equal(insufficient.reason, 'insufficient_scope');

  const wrongAud = service._sign({
    typ: 'at',
    jti: crypto.randomUUID(),
    cid: decodePayload(client.client_id).cid,
    scope: 'mcp:deploy',
    aud: 'https://other.test/mcp',
    sub: 'someone@example.com',
    iat: nowSec,
    exp: nowSec + 3600,
  });
  assert.equal(service.authenticate(`Bearer ${wrongAud}`).reason, 'invalid');

  const emptySub = service._sign({
    typ: 'at',
    jti: crypto.randomUUID(),
    cid: decodePayload(client.client_id).cid,
    scope: 'mcp:deploy',
    aud: service.resource,
    sub: '',
    iat: nowSec,
    exp: nowSec + 3600,
  });
  assert.equal(service.authenticate(`Bearer ${emptySub}`).reason, 'invalid');

  const otherUser = service._sign({
    typ: 'at',
    jti: crypto.randomUUID(),
    cid: decodePayload(client.client_id).cid,
    scope: 'mcp:deploy',
    aud: service.resource,
    sub: 'second.user@example.com',
    iat: nowSec,
    exp: nowSec + 3600,
  });
  const otherAuth = service.authenticate(`Bearer ${otherUser}`);
  assert.equal(otherAuth.ok, true);
  assert.equal(otherAuth.claims.sub, 'second.user@example.com');

  advanceMs(3601 * 1000);
  assert.equal(service.authenticate(`Bearer ${tokens.access_token}`).reason, 'invalid');
});

test('client metadata too large is rejected and signed client tokens cannot be forged', () => {
  const { service } = makeService();
  assert.throws(() => service.registerClient('not-an-object', { ip: '203.0.113.13' }), isOAuthError(400, 'invalid_client_metadata'));
  // Tampering with client_id fails verification.
  const client = registerPublic(service, 'https://client.test/cb', '203.0.113.14').body;
  const forged = `${client.client_id.slice(0, -2)}aa`;
  const validation = service.validateAuthorizationRequest({
    response_type: 'code',
    client_id: forged,
    redirect_uri: 'https://client.test/cb',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
  });
  assert.equal(validation.kind, 'html_error');
});
