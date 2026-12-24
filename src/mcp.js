const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const FALLBACK_PROTOCOL_VERSION = '2025-06-18';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolErrorText(err) {
  if (err && err.expose === false) return 'Error: Internal server error';
  const message = err && typeof err.message === 'string' && err.message !== '' ? err.message : 'Unknown error';
  return `Error: ${message}`;
}

export const TOOLS = [
  {
    name: 'deploy_service',
    description:
      'Start an asynchronous deployment or replacement of a GitHub release service at /<route>. Downloads the release, starts it, and waits for health checks in the background. Returns a job id immediately; poll get_deployment with the jobId until status is "succeeded" or "failed".',
    inputSchema: {
      type: 'object',
      properties: {
        route: {
          type: 'string',
          description: 'Single URL path segment starting with "/", e.g. "/app1" (lowercase letters, digits, ".", "_", "-"; 1-63 chars). Reserved: /_admin, /ui, /mcp, /oauth, /.well-known.',
        },
        repo: {
          type: 'string',
          description: 'GitHub repository in "owner/repo" form.',
        },
        tag: {
          type: 'string',
          description: 'Release tag to download, e.g. "latest" or "v1.2.3". Defaults to "latest".',
          default: 'latest',
        },
        asset: {
          type: 'string',
          description: 'Release asset name substring (e.g. "linux-amd64") or "source" for the repository source archive. Defaults to "source".',
          default: 'source',
        },
        startCmd: {
          type: 'string',
          description: 'Shell command run in the extracted directory; the service must listen on 127.0.0.1:$PORT.',
        },
        env: {
          type: 'object',
          description: 'Optional environment variables with string values. PORT, HOST, HOSTNAME and BIND_HOST are reserved and injected by ZLambda.',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['route', 'repo', 'startCmd'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_deployment',
    description:
      'Get the current status and result of an asynchronous deployment job created by deploy_service. Status is one of "queued", "running", "succeeded", or "failed".',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'Job id returned by deploy_service.',
        },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_services',
    description:
      'List all deployed services with their route, status, repository, release tag, port, pid, restart count and timestamps.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'delete_service',
    description:
      'Delete a deployed service: removes its route from the gateway, stops its process, deletes its files, and updates persisted state. Example route: "/app1".',
    inputSchema: {
      type: 'object',
      properties: {
        route: {
          type: 'string',
          description: 'Service route to delete, e.g. "/app1".',
        },
      },
      required: ['route'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_dashboard_metrics',
    description:
      'Get control-plane and service metrics: totals, control-plane memory, uptime, and per-service port, pid, memory usage, CPU usage and restart count.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

export class McpHandler {
  constructor({ manager, logger = console, serverInfo = { name: 'zlambda', version: '0.1.0' } } = {}) {
    if (!manager) throw new Error('McpHandler requires a manager');
    this.manager = manager;
    this.logger = logger || console;
    this.serverInfo = { ...serverInfo };
    this.lastNegotiatedVersion = FALLBACK_PROTOCOL_VERSION;
  }

  negotiateVersion(params) {
    const requested = isObject(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
    if (requested && PROTOCOL_VERSIONS.includes(requested)) return requested;
    return FALLBACK_PROTOCOL_VERSION;
  }

  async _callTool(name, args) {
    switch (name) {
      case 'deploy_service': {
        const payload = {};
        for (const key of ['route', 'repo', 'tag', 'asset', 'startCmd', 'env']) {
          if (args[key] !== undefined) {
            Object.defineProperty(payload, key, {
              value: args[key],
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
        return this.manager.enqueueDeploy(payload);
      }
      case 'get_deployment': {
        if (typeof args.jobId !== 'string' || args.jobId === '') {
          throw new Error('jobId is required and must be a string');
        }
        const job = this.manager.getJob(args.jobId);
        if (!job) throw new Error(`Deployment job not found: ${args.jobId}`);
        return job;
      }
      case 'list_services':
        return { routes: this.manager.getRoutes() };
      case 'delete_service': {
        if (typeof args.route !== 'string' || args.route.trim() === '') {
          throw new Error('route is required and must be a string like "/app1"');
        }
        return this.manager.remove(args.route);
      }
      case 'get_dashboard_metrics':
        return this.manager.getMetrics();
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async handleMessage(message) {
    const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    const idOf = (value) => {
      if (!isObject(value)) return null;
      if (!hasOwn(value, 'id')) return null;
      const id = value.id;
      return id === null || typeof id === 'string' || typeof id === 'number' ? id : null;
    };

    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return errorResponse(idOf(message), -32600, 'Invalid Request');
    }

    const hasId = hasOwn(message, 'id') && message.id !== undefined;
    if (!hasId) {
      // Notifications (including notifications/initialized and notifications/cancelled)
      // never produce a response and never execute tools.
      return null;
    }

    const id = message.id;
    if (id !== null && typeof id !== 'string' && typeof id !== 'number') {
      return errorResponse(null, -32600, 'Invalid Request');
    }

    if (hasOwn(message, 'params') && message.params !== undefined && !isObject(message.params)) {
      return errorResponse(id, -32602, 'Invalid params');
    }
    const params = isObject(message.params) ? message.params : {};

    switch (message.method) {
      case 'initialize': {
        const protocolVersion = this.negotiateVersion(params);
        this.lastNegotiatedVersion = protocolVersion;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { ...this.serverInfo },
            instructions:
              'Deploy, inspect, and remove GitHub release services hosted by ZLambda. deploy_service is asynchronous: poll get_deployment until succeeded or failed. Services are reachable at the returned route path.',
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
      case 'tools/call': {
        const { name } = params;
        if (typeof name !== 'string' || name === '') {
          return errorResponse(id, -32602, 'Invalid params: tool name is required');
        }
        if (!TOOLS.some((tool) => tool.name === name)) {
          return errorResponse(id, -32602, `Unknown tool: ${name}`);
        }
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!isObject(args)) {
          return errorResponse(id, -32602, 'Invalid params: arguments must be an object');
        }
        try {
          const result = await this._callTool(name, args);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            },
          };
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: toolErrorText(err) }],
              isError: true,
            },
          };
        }
      }
      default:
        return errorResponse(id, -32601, `Method not found: ${message.method}`);
    }
  }
}
