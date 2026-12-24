import { isPlainObject } from '../validate.js';

const REQUEST_TIMEOUT_MS = 15000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [500, 1500];
const MAX_PAGES = 5;
const PAGE_SIZE = 100;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function serializeState(routes) {
  return `${JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), routes }, null, 2)}\n`;
}

function isUsableStateContent(content) {
  if (typeof content !== 'string') return false;
  if (content.trim() === '') return true;
  try {
    const data = JSON.parse(content);
    return isPlainObject(data) && data.version === 1 && Array.isArray(data.routes);
  } catch {
    return false;
  }
}

export class GistStateStore {
  constructor({
    token,
    gistId = '',
    filename = 'zlambda-state.json',
    logger = console,
    apiBase = 'https://api.github.com',
    fetchImpl = globalThis.fetch,
  } = {}) {
    if (!token || typeof token !== 'string') {
      throw new Error('GistStateStore requires a GitHub token');
    }
    if (typeof fetchImpl !== 'function') {
      throw new Error('GistStateStore requires a fetch implementation');
    }
    this.token = token;
    this.gistId = typeof gistId === 'string' ? gistId.trim() : '';
    this.filename = typeof filename === 'string' && filename.trim() !== '' ? filename.trim() : 'zlambda-state.json';
    this.logger = logger || console;
    this.apiBase = String(apiBase || 'https://api.github.com').replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  _headers(hasBody) {
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'zlambda',
    };
    if (hasBody) headers['Content-Type'] = 'application/json';
    return headers;
  }

  _hint(status) {
    if (status === 401 || status === 403 || status === 404) {
      return ' Check that GITHUB_TOKEN is a classic personal access token with the "gist" scope (and the "repo" scope for private repositories).';
    }
    return '';
  }

  async _request(method, apiPath, body, { allowNotFound = false } = {}) {
    const url = `${this.apiBase}${apiPath}`;
    const hasBody = body !== undefined;
    let lastError = null;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await sleep(RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]);
      }

      let res;
      let text;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: this._headers(hasBody),
          body: hasBody ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        text = await res.text();
      } catch (err) {
        lastError = new Error(`GitHub API ${method} ${apiPath} request failed: ${err?.message || err}`);
        continue;
      }

      const status = res.status;
      if (status >= 200 && status < 300) {
        if (!text) return null;
        try {
          return JSON.parse(text);
        } catch {
          throw new Error(`GitHub API ${method} ${apiPath} returned invalid JSON`);
        }
      }

      if (allowNotFound && status === 404) return null;

      const snippet = String(text || '').slice(0, 300);
      const error = new Error(`GitHub API ${method} ${apiPath} failed (${status}): ${snippet}${this._hint(status)}`);
      error.status = status;
      if (status === 429 || status >= 500) {
        lastError = error;
        continue;
      }
      throw error;
    }

    throw lastError || new Error(`GitHub API ${method} ${apiPath} failed`);
  }

  async ensureGistId() {
    if (this.gistId) return this.gistId;

    const candidates = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const gists = await this._request('GET', `/gists?per_page=${PAGE_SIZE}&page=${page}`);
      if (!Array.isArray(gists) || gists.length === 0) break;
      for (const gist of gists) {
        if (
          gist
          && gist.id
          && gist.description === 'zlambda-state'
          && gist.files
          && Object.prototype.hasOwnProperty.call(gist.files, this.filename)
        ) {
          candidates.push(gist);
        }
      }
      if (gists.length < PAGE_SIZE) break;
    }

    for (const candidate of candidates) {
      let detail = null;
      try {
        detail = await this._request('GET', `/gists/${encodeURIComponent(candidate.id)}`);
      } catch {
        detail = null;
      }
      const file = detail?.files?.[this.filename];
      if (isUsableStateContent(file?.content)) {
        this.gistId = candidate.id;
        this.logger.log?.(`[state] Using existing state gist ${this.gistId}`);
        return this.gistId;
      }
    }

    if (candidates.length > 0) {
      this.gistId = candidates[0].id;
      this.logger.warn?.(`[state] Using existing state gist ${this.gistId} (state file could not be verified before loading)`);
      return this.gistId;
    }

    const created = await this._request('POST', '/gists', {
      description: 'zlambda-state',
      public: false,
      files: {
        [this.filename]: { content: serializeState([]) },
      },
    });
    if (!created || typeof created.id !== 'string' || created.id === '') {
      throw new Error('GitHub API POST /gists did not return a gist id');
    }
    this.gistId = created.id;
    this.logger.warn?.(
      `[state] Created private state gist ${this.gistId}; set GIST_ID=${this.gistId} to reuse it across restarts`,
    );
    return this.gistId;
  }

  async _fetchRaw(rawUrl) {
    let res;
    let text;
    try {
      res = await this.fetchImpl(rawUrl, {
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'zlambda',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      throw new Error(`Failed to fetch raw state content from GitHub: ${err?.message || err}`);
    }
    if (!res.ok) {
      throw new Error(`Failed to fetch raw state content (${res.status}): ${String(text || '').slice(0, 300)}`);
    }
    return text;
  }

  async load() {
    const id = await this.ensureGistId();
    const gist = await this._request('GET', `/gists/${encodeURIComponent(id)}`);
    const file = gist?.files?.[this.filename];
    if (!file) return [];

    let content;
    if (file.truncated && file.raw_url) {
      content = await this._fetchRaw(file.raw_url);
    } else {
      content = file.content;
    }
    if (typeof content !== 'string' || content.trim() === '') return [];

    let data;
    try {
      data = JSON.parse(content);
    } catch {
      throw new Error(`Invalid state in gist ${id} (${this.filename}): not valid JSON`);
    }
    if (!isPlainObject(data) || data.version !== 1 || !Array.isArray(data.routes)) {
      throw new Error(`Invalid state in gist ${id} (${this.filename}): expected { "version": 1, "routes": [...] }`);
    }
    return data.routes;
  }

  async save(routes) {
    if (!Array.isArray(routes)) {
      throw new Error('State routes must be an array');
    }
    const id = await this.ensureGistId();
    await this._request('PATCH', `/gists/${encodeURIComponent(id)}`, {
      files: {
        [this.filename]: { content: serializeState(routes) },
      },
    });
  }
}
