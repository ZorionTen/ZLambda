import { ValidationError } from './errors.js';

export const RESERVED_ROUTES = new Set(['/_admin', '/ui', '/db', '/v1', '/mcp', '/oauth', '/.well-known']);

const ROUTE_PATTERN = /^\/[a-z0-9][a-z0-9._-]{0,62}$/;
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,100}$/;
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,127}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const RESERVED_ENV_KEYS = new Set(['PORT', 'HOST', 'HOSTNAME', 'BIND_HOST']);

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateRoute(value) {
  if (typeof value !== 'string') {
    throw new ValidationError('route must be a string like "/my-app"');
  }
  if (RESERVED_ROUTES.has(value)) {
    throw new ValidationError(`route "${value}" is reserved; choose another route`);
  }
  if (!ROUTE_PATTERN.test(value)) {
    throw new ValidationError(
      'route must be a single lowercase path segment: "/" followed by 1-63 chars of a-z, 0-9, ".", "_", "-" (no nested paths or trailing slash)',
    );
  }
  if (RESERVED_ROUTES.has(value)) {
    throw new ValidationError(`route "${value}" is reserved; choose another route`);
  }
  return value;
}

export function normalizeRouteParam(raw) {
  if (typeof raw !== 'string') {
    throw new ValidationError('route must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new ValidationError('route must not be empty');
  }
  const route = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return validateRoute(route);
}

export function routeSlug(route) {
  validateRoute(route);
  return route.slice(1);
}

export function validateDefinition(input) {
  if (!isPlainObject(input)) {
    throw new ValidationError('service definition must be a JSON object');
  }

  const route = validateRoute(input.route);

  const { repo } = input;
  if (typeof repo !== 'string' || repo === '') {
    throw new ValidationError('repo is required and must be a string like "owner/repository"');
  }
  if (repo.length > 200) {
    throw new ValidationError('repo must be at most 200 characters long');
  }
  if (!REPO_PATTERN.test(repo)) {
    throw new ValidationError('repo must look like "owner/repository" using letters, digits, ".", "_", "-" (single slash)');
  }
  const [owner, repoName] = repo.split('/');
  if (owner === '.' || owner === '..' || repoName === '.' || repoName === '..') {
    throw new ValidationError('repo owner and repository name must not be "." or ".."');
  }

  const rawTag = input.tag === undefined || input.tag === null ? 'latest' : input.tag;
  if (typeof rawTag !== 'string' || !TAG_PATTERN.test(rawTag)) {
    throw new ValidationError('tag must be a release tag like "latest" or "v1.2.3" (letters, digits, ".", "_", "+", "/", "-")');
  }
  const tag = rawTag;

  let asset;
  if (input.asset === undefined || input.asset === null || input.asset === '') {
    asset = 'source';
  } else {
    if (typeof input.asset !== 'string') {
      throw new ValidationError('asset must be a string (e.g. "linux-amd64") or "source"');
    }
    const trimmed = input.asset.trim();
    if (trimmed === '') {
      throw new ValidationError('asset must not be blank; use "source" for repository archives');
    }
    if (trimmed.length > 128) {
      throw new ValidationError('asset must be at most 128 characters long');
    }
    if (CONTROL_CHARS.test(trimmed)) {
      throw new ValidationError('asset must not contain control characters');
    }
    asset = trimmed === 'source' ? 'source' : trimmed;
  }

  if (typeof input.startCmd !== 'string') {
    throw new ValidationError('startCmd is required and must be a string');
  }
  if (input.startCmd.includes('\0')) {
    throw new ValidationError('startCmd must not contain NUL characters');
  }
  const startCmd = input.startCmd.trim();
  if (startCmd === '') {
    throw new ValidationError('startCmd must not be empty');
  }
  if (startCmd.length > 1024) {
    throw new ValidationError('startCmd must be at most 1024 characters long');
  }

  const env = {};
  if (input.env !== undefined) {
    if (!isPlainObject(input.env)) {
      throw new ValidationError('env must be a plain object of string values');
    }
    const entries = Object.entries(input.env);
    if (entries.length > 64) {
      throw new ValidationError('env may contain at most 64 entries');
    }
    for (const [key, value] of entries) {
      if (!ENV_KEY_PATTERN.test(key)) {
        throw new ValidationError(`invalid env key "${key}": must match [A-Za-z_][A-Za-z0-9_]* (max 128 chars)`);
      }
      if (RESERVED_ENV_KEYS.has(key)) {
        throw new ValidationError(`env key "${key}" is reserved and injected by ZLambda; remove it from env`);
      }
      if (typeof value !== 'string') {
        throw new ValidationError(`env value for "${key}" must be a string`);
      }
      if (value.length > 4096) {
        throw new ValidationError(`env value for "${key}" must be at most 4096 characters long`);
      }
      if (value.includes('\0')) {
        throw new ValidationError(`env value for "${key}" must not contain NUL characters`);
      }
      Object.defineProperty(env, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  return { route, repo, tag, asset, startCmd, env };
}
