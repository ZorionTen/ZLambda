import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESERVED_ROUTES,
  validateRoute,
  normalizeRouteParam,
  routeSlug,
  validateDefinition,
} from '../src/validate.js';
import { ValidationError } from '../src/errors.js';

const baseDef = () => ({ route: '/app', repo: 'owner/repo', startCmd: 'node server.js' });

test('validateRoute accepts valid single-segment lowercase routes', () => {
  assert.equal(validateRoute('/a'), '/a');
  assert.equal(validateRoute('/app'), '/app');
  assert.equal(validateRoute('/my-app_1.2'), '/my-app_1.2');
  assert.equal(validateRoute('/0start'), '/0start');
  assert.equal(validateRoute(`/${'a'.repeat(63)}`), `/${'a'.repeat(63)}`);
  assert.equal(RESERVED_ROUTES.size, 7);
  assert.equal(RESERVED_ROUTES.has('/db'), true);
  assert.equal(RESERVED_ROUTES.has('/v1'), true);
});

test('validateRoute rejects invalid routes with ValidationError', () => {
  const bad = [
    'app', '/', '', '/App', '/app/', '/a/b', '/a b', '/-app', '/_app',
    `/${'a'.repeat(64)}`, null, undefined, 42, '/app?x=1', '/app#x',
  ];
  for (const route of bad) {
    assert.throws(() => validateRoute(route), ValidationError, `expected ${String(route)} to be rejected`);
  }
});

test('validateRoute rejects every reserved route', () => {
  for (const reserved of ['/_admin', '/ui', '/db', '/v1', '/mcp', '/oauth', '/.well-known']) {
    assert.throws(() => validateRoute(reserved), (err) => {
      assert.ok(err instanceof ValidationError);
      assert.match(err.message, /reserved/i);
      return true;
    });
  }
});

test('normalizeRouteParam adds a leading slash and validates', () => {
  assert.equal(normalizeRouteParam('app'), '/app');
  assert.equal(normalizeRouteParam('/app'), '/app');
  assert.equal(normalizeRouteParam('  app  '), '/app');
  assert.equal(normalizeRouteParam('/my-app'), '/my-app');
  assert.throws(() => normalizeRouteParam(''), ValidationError);
  assert.throws(() => normalizeRouteParam('   '), ValidationError);
  assert.throws(() => normalizeRouteParam('/App'), ValidationError);
  assert.throws(() => normalizeRouteParam('_admin'), ValidationError);
  assert.throws(() => normalizeRouteParam(null), ValidationError);
});

test('routeSlug validates and strips the slash', () => {
  assert.equal(routeSlug('/my-app'), 'my-app');
  assert.equal(routeSlug('/a'), 'a');
  assert.throws(() => routeSlug('/a/b'), ValidationError);
  assert.throws(() => routeSlug('/_admin'), ValidationError);
  assert.throws(() => routeSlug('my-app'), ValidationError);
});

test('validateDefinition applies defaults and returns only known fields', () => {
  const def = validateDefinition({
    ...baseDef(),
    healthPath: '/healthz',
    unknownField: true,
  });
  assert.deepEqual(def, {
    route: '/app',
    repo: 'owner/repo',
    tag: 'latest',
    asset: 'source',
    startCmd: 'node server.js',
    env: {},
  });
  assert.deepEqual(Object.keys(def).sort(), ['asset', 'env', 'repo', 'route', 'startCmd', 'tag']);
});

test('validateDefinition preserves asset substring and trims values', () => {
  const def = validateDefinition({
    route: '/app',
    repo: 'owner/repo',
    tag: 'v1.2.3',
    asset: '  linux-amd64  ',
    startCmd: '  node server.js  ',
    env: { NODE_ENV: 'production', FOO: 'bar' },
  });
  assert.equal(def.asset, 'linux-amd64');
  assert.equal(def.tag, 'v1.2.3');
  assert.equal(def.startCmd, 'node server.js');
  assert.deepEqual(def.env, { NODE_ENV: 'production', FOO: 'bar' });
  assert.equal(validateDefinition({ ...baseDef(), asset: '' }).asset, 'source');
  assert.equal(validateDefinition({ ...baseDef(), asset: null }).asset, 'source');
  assert.equal(validateDefinition({ ...baseDef(), asset: 'source' }).asset, 'source');
  assert.equal(validateDefinition({ ...baseDef(), asset: ' linux-amd64 ' }).asset, 'linux-amd64');
});

test('validateDefinition rejects invalid asset values', () => {
  for (const asset of ['   ', 42, {}, 'a'.repeat(129), 'bad\nasset', 'bad\0asset']) {
    assert.throws(() => validateDefinition({ ...baseDef(), asset }), ValidationError);
  }
});

test('validateDefinition rejects non-object input', () => {
  for (const input of [null, undefined, [], 'x', 1, true]) {
    assert.throws(() => validateDefinition(input), ValidationError);
  }
});

test('validateDefinition rejects invalid repo values', () => {
  const bad = [
    '', 'repo', '/repo', 'owner/', 'owner/repo/extra', 'owner/..', 'owner/.', '../repo',
    `.owner/repo`, 'owner/repo name', 'own er/repo', 'owner/repo:tag', 'owner\\repo',
    'a'.repeat(10), `${'a'.repeat(101)}/repo`, `owner/${'r'.repeat(101)}`,
    `${'a'.repeat(100)}/${'r'.repeat(100)}`, // 201 chars total
    42, null,
  ];
  for (const repo of bad) {
    assert.throws(() => validateDefinition({ ...baseDef(), repo }), ValidationError, `repo=${String(repo)}`);
  }
  const maxValid = validateDefinition({ ...baseDef(), repo: `${'a'.repeat(100)}/${'r'.repeat(99)}` });
  assert.equal(maxValid.repo.length, 200);
  assert.equal(validateDefinition({ ...baseDef(), repo: 'My_Org/my.repo-1' }).repo, 'My_Org/my.repo-1');
});

test('validateDefinition validates tag', () => {
  assert.equal(validateDefinition({ ...baseDef(), tag: 'v1.2.3' }).tag, 'v1.2.3');
  assert.equal(validateDefinition({ ...baseDef(), tag: 'release/1.0+build_2' }).tag, 'release/1.0+build_2');
  for (const tag of ['', '.bad', '-bad', 'has space', 'bad~tag', 'a'.repeat(129), 123, {}]) {
    assert.throws(() => validateDefinition({ ...baseDef(), tag }), ValidationError, `tag=${String(tag)}`);
  }
});

test('validateDefinition validates startCmd', () => {
  assert.equal(validateDefinition({ ...baseDef(), startCmd: '  ./run  ' }).startCmd, './run');
  for (const startCmd of ['', '   ', 'a\0b', 'x'.repeat(1025), 123, null, undefined]) {
    assert.throws(() => validateDefinition({ ...baseDef(), startCmd }), ValidationError);
  }
  assert.equal(validateDefinition({ ...baseDef(), startCmd: 'x'.repeat(1024) }).startCmd.length, 1024);
});

test('validateDefinition validates env', () => {
  for (const env of [null, [], 'FOO=bar', 42]) {
    assert.throws(() => validateDefinition({ ...baseDef(), env }), ValidationError);
  }
  const tooMany = {};
  for (let i = 0; i < 65; i += 1) tooMany[`K${i}`] = 'v';
  assert.throws(() => validateDefinition({ ...baseDef(), env: tooMany }), ValidationError);
  const sixtyFour = {};
  for (let i = 0; i < 64; i += 1) sixtyFour[`K${i}`] = 'v';
  assert.equal(Object.keys(validateDefinition({ ...baseDef(), env: sixtyFour }).env).length, 64);

  for (const key of ['1ABC', 'BAD-KEY', 'BAD KEY', '', 'A'.repeat(129), 'k.d']) {
    assert.throws(() => validateDefinition({ ...baseDef(), env: { [key]: 'v' } }), ValidationError, `key=${key}`);
  }
  for (const key of ['PORT', 'HOST', 'HOSTNAME', 'BIND_HOST']) {
    assert.throws(() => validateDefinition({ ...baseDef(), env: { [key]: 'x' } }), (err) => {
      assert.ok(err instanceof ValidationError);
      assert.match(err.message, /reserved/i);
      return true;
    });
  }
  assert.equal(validateDefinition({ ...baseDef(), env: { port: '1' } }).env.port, '1');

  for (const value of [123, null, true, {}, ['x'], 'x'.repeat(4097), 'a\0b']) {
    assert.throws(() => validateDefinition({ ...baseDef(), env: { FOO: value } }), ValidationError);
  }
  assert.equal(validateDefinition({ ...baseDef(), env: { FOO: 'x'.repeat(4096) } }).env.FOO.length, 4096);
  assert.equal(validateDefinition({ ...baseDef(), env: { _A: '', _b1: 'ok' } }).env._b1, 'ok');
});

test('validateDefinition returns an env copy independent from input', () => {
  const input = { ...baseDef(), env: { FOO: 'bar' } };
  const def = validateDefinition(input);
  assert.notEqual(def.env, input.env);
  def.env.FOO = 'changed';
  assert.equal(input.env.FOO, 'bar');
});
