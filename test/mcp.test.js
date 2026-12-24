import test from 'node:test';
import assert from 'node:assert/strict';
import { McpHandler, TOOLS } from '../src/mcp.js';
import { validateDefinition } from '../src/validate.js';
import { AppError } from '../src/errors.js';

const quietLogger = { log() {}, error() {}, warn() {} };

function makeFakeManager() {
  const calls = { enqueue: [], remove: [] };
  const jobs = new Map();
  const manager = {
    enqueueDeploy(input) {
      const def = validateDefinition(input);
      calls.enqueue.push(def);
      const job = {
        jobId: `job-${jobs.size + 1}`,
        route: def.route,
        status: 'queued',
        createdAt: 1000,
        startedAt: null,
        finishedAt: null,
        service: null,
        error: null,
      };
      jobs.set(job.jobId, job);
      return { ...job };
    },
    getJob(jobId) {
      const job = jobs.get(jobId);
      return job ? { ...job } : null;
    },
    getRoutes() {
      return [{ route: '/app1', status: 'running', port: 3001, pid: 42 }];
    },
    remove(route) {
      calls.remove.push(route);
      if (manager.removeError) throw manager.removeError;
      return { deleted: true, route: route.startsWith('/') ? route : `/${route}` };
    },
    getMetrics() {
      return { timestamp: '2026-01-01T00:00:00.000Z', totals: { services: 1, running: 1 }, services: [] };
    },
  };
  return { manager, calls, jobs };
}

function makeHandler() {
  const { manager, calls, jobs } = makeFakeManager();
  const handler = new McpHandler({ manager, logger: quietLogger });
  return { handler, manager, calls, jobs };
}

function request(id, method, params) {
  const msg = { jsonrpc: '2.0', id, method };
  if (params !== undefined) msg.params = params;
  return msg;
}

function textResult(response) {
  assert.equal(Array.isArray(response.result.content), true);
  assert.equal(response.result.content[0].type, 'text');
  return JSON.parse(response.result.content[0].text);
}

test('TOOLS expose the documented tool schemas', () => {
  assert.deepEqual(
    TOOLS.map((t) => t.name),
    ['deploy_service', 'get_deployment', 'list_services', 'delete_service', 'get_dashboard_metrics'],
  );
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 20);
  }
  const deploy = TOOLS.find((t) => t.name === 'deploy_service');
  assert.deepEqual(deploy.inputSchema.required, ['route', 'repo', 'startCmd']);
  assert.equal(deploy.inputSchema.properties.tag.default, 'latest');
  assert.equal(deploy.inputSchema.properties.asset.default, 'source');
  assert.equal(deploy.inputSchema.properties.env.additionalProperties.type, 'string');
  assert.ok(/poll get_deployment/i.test(deploy.description));
  const getDep = TOOLS.find((t) => t.name === 'get_deployment');
  assert.deepEqual(getDep.inputSchema.required, ['jobId']);
  const del = TOOLS.find((t) => t.name === 'delete_service');
  assert.deepEqual(del.inputSchema.required, ['route']);
});

test('initialize negotiates protocol version and returns capabilities', async () => {
  const { handler } = makeHandler();
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    const res = await handler.handleMessage(request(1, 'initialize', {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    }));
    assert.equal(res.jsonrpc, '2.0');
    assert.equal(res.id, 1);
    assert.equal(res.result.protocolVersion, version);
    assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } });
    assert.deepEqual(res.result.serverInfo, { name: 'zlambda', version: '0.1.0' });
    assert.match(res.result.instructions, /deploy_service/);
    assert.match(res.result.instructions, /get_deployment/);
  }
  const fallback = await handler.handleMessage(request(2, 'initialize', { protocolVersion: '1999-01-01' }));
  assert.equal(fallback.result.protocolVersion, '2025-06-18');
  const noParams = await handler.handleMessage(request(3, 'initialize'));
  assert.equal(noParams.result.protocolVersion, '2025-06-18');
  assert.equal(handler.negotiateVersion({ protocolVersion: '2025-03-26' }), '2025-03-26');
  assert.equal(handler.negotiateVersion(undefined), '2025-06-18');
  assert.equal(handler.negotiateVersion({ protocolVersion: 'bogus' }), '2025-06-18');
});

test('ping, tools/list and unknown methods', async () => {
  const { handler } = makeHandler();
  const ping = await handler.handleMessage(request('p1', 'ping'));
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 'p1', result: {} });

  const list = await handler.handleMessage(request(5, 'tools/list'));
  assert.equal(list.result.tools.length, 5);
  assert.deepEqual(list.result.tools.map((t) => t.name), TOOLS.map((t) => t.name));

  const unknown = await handler.handleMessage(request(6, 'does/not/exist'));
  assert.equal(unknown.id, 6);
  assert.equal(unknown.error.code, -32601);
  assert.match(unknown.error.message, /Method not found/);
  assert.equal('result' in unknown, false);
});

test('notifications return null and never execute tools', async () => {
  const { handler, calls } = makeHandler();
  assert.equal(await handler.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await handler.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }), null);
  assert.equal(
    await handler.handleMessage({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'deploy_service', arguments: { route: '/n', repo: 'a/b', startCmd: 'node x' } },
    }),
    null,
  );
  assert.equal(await handler.handleMessage({ jsonrpc: '2.0', method: 'unknown/notification' }), null);
  assert.equal(calls.enqueue.length, 0);
});

test('invalid JSON-RPC messages produce -32600/-32602 with safe ids', async () => {
  const { handler } = makeHandler();
  const cases = [null, 'hello', 42, [], {}, { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1 }];
  for (const bad of cases) {
    const res = await handler.handleMessage(bad);
    assert.ok(res && res.error, `expected error for ${JSON.stringify(bad)}`);
    assert.equal(res.jsonrpc, '2.0');
    const expectedId = bad && typeof bad === 'object' && bad.id === 1 ? 1 : null;
    assert.equal(res.id, expectedId);
    assert.equal(res.error.code, -32600);
  }
  const withId = await handler.handleMessage({ jsonrpc: '2.0', id: 9 });
  assert.equal(withId.id, 9);
  assert.equal(withId.error.code, -32600);

  const badId = await handler.handleMessage({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' });
  assert.equal(badId.id, null);
  assert.equal(badId.error.code, -32600);

  const nullId = await handler.handleMessage({ jsonrpc: '2.0', id: null, method: 'ping' });
  assert.deepEqual(nullId, { jsonrpc: '2.0', id: null, result: {} });

  const badParams = await handler.handleMessage({ jsonrpc: '2.0', id: 4, method: 'ping', params: [1, 2] });
  assert.equal(badParams.error.code, -32602);
});

test('tools/call deploy_service queues a job and validates input as a tool error', async () => {
  const { handler, calls } = makeHandler();
  const res = await handler.handleMessage(request(10, 'tools/call', {
    name: 'deploy_service',
    arguments: {
      route: '/app2',
      repo: 'owner/two',
      startCmd: 'node server.mjs',
      env: { APP_VERSION: 'v2' },
      ignored: 'extra',
    },
  }));
  assert.equal('error' in res, false);
  const job = textResult(res);
  assert.equal(job.jobId, 'job-1');
  assert.equal(job.route, '/app2');
  assert.equal(job.status, 'queued');
  assert.deepEqual(calls.enqueue, [{
    route: '/app2',
    repo: 'owner/two',
    tag: 'latest',
    asset: 'source',
    startCmd: 'node server.mjs',
    env: { APP_VERSION: 'v2' },
  }]);

  const invalid = await handler.handleMessage(request(11, 'tools/call', {
    name: 'deploy_service',
    arguments: { route: '/app3', repo: 'owner/three' },
  }));
  assert.equal('error' in invalid, false);
  assert.equal(invalid.result.isError, true);
  assert.match(invalid.result.content[0].text, /^Error: /);
  assert.match(invalid.result.content[0].text, /startCmd/i);
  assert.equal(calls.enqueue.length, 1);
});

test('get_deployment, list_services, delete_service and get_dashboard_metrics', async () => {
  const { handler, manager, calls } = makeHandler();
  const deployRes = await handler.handleMessage(request(1, 'tools/call', {
    name: 'deploy_service',
    arguments: { route: '/app1', repo: 'owner/one', startCmd: 'node server.mjs' },
  }));
  const job = textResult(deployRes);

  const got = await handler.handleMessage(request(2, 'tools/call', { name: 'get_deployment', arguments: { jobId: job.jobId } }));
  assert.equal(textResult(got).jobId, job.jobId);
  assert.equal(textResult(got).status, 'queued');

  const missingJob = await handler.handleMessage(request(3, 'tools/call', { name: 'get_deployment', arguments: { jobId: 'nope' } }));
  assert.equal(missingJob.result.isError, true);
  assert.match(missingJob.result.content[0].text, /Deployment job not found: nope/);

  const noJob = await handler.handleMessage(request(4, 'tools/call', { name: 'get_deployment', arguments: {} }));
  assert.equal(noJob.result.isError, true);
  assert.match(noJob.result.content[0].text, /jobId/);

  const listed = await handler.handleMessage(request(5, 'tools/call', { name: 'list_services' }));
  assert.deepEqual(textResult(listed), { routes: [{ route: '/app1', status: 'running', port: 3001, pid: 42 }] });

  const metrics = await handler.handleMessage(request(6, 'tools/call', { name: 'get_dashboard_metrics', arguments: {} }));
  assert.equal(textResult(metrics).totals.services, 1);

  const del = await handler.handleMessage(request(7, 'tools/call', { name: 'delete_service', arguments: { route: '/app1' } }));
  assert.deepEqual(textResult(del), { deleted: true, route: '/app1' });
  assert.deepEqual(calls.remove, ['/app1']);

  const delMissing = await handler.handleMessage(request(8, 'tools/call', { name: 'delete_service', arguments: {} }));
  assert.equal(delMissing.result.isError, true);
  assert.match(delMissing.result.content[0].text, /route/);

  manager.removeError = new AppError('internal database detail', { statusCode: 500, expose: false });
  const hidden = await handler.handleMessage(request(9, 'tools/call', { name: 'delete_service', arguments: { route: '/app1' } }));
  assert.equal(hidden.result.isError, true);
  assert.equal(hidden.result.content[0].text, 'Error: Internal server error');
  assert.equal(hidden.result.content[0].text.includes('internal database detail'), false);
  assert.equal(hidden.result.content[0].text.includes('at '), false);

  manager.removeError = new Error('plain failure');
  const plain = await handler.handleMessage(request(10, 'tools/call', { name: 'delete_service', arguments: { route: '/app1' } }));
  assert.equal(plain.result.isError, true);
  assert.equal(plain.result.content[0].text, 'Error: plain failure');
});

test('tools/call rejects unknown tools and malformed params at JSON-RPC level', async () => {
  const { handler } = makeHandler();
  const unknown = await handler.handleMessage(request(20, 'tools/call', { name: 'rm_rf', arguments: {} }));
  assert.equal(unknown.error.code, -32602);
  assert.match(unknown.error.message, /Unknown tool: rm_rf/);
  assert.equal('result' in unknown, false);

  const noName = await handler.handleMessage(request(21, 'tools/call', { arguments: {} }));
  assert.equal(noName.error.code, -32602);

  const badArgs = await handler.handleMessage(request(22, 'tools/call', { name: 'list_services', arguments: [] }));
  assert.equal(badArgs.error.code, -32602);
});
