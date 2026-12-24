import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  AppError,
  ConflictError,
  NotFoundError,
} from './errors.js';
import { isPlainObject, normalizeRouteParam, routeSlug, validateDefinition } from './validate.js';
import { buildServiceRoute, serviceRouteId } from './caddy.js';
import { downloadWithEget } from './downloader.js';
import { waitForHealth } from './health.js';
import { SupervisedProcess } from './process-supervisor.js';
import { MetricsCollector } from './metrics.js';

const MAX_JOBS = 50;
const JOB_TTL_MS = 60 * 60 * 1000;

export class PortAllocator {
  constructor(start, end) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
      throw new Error(`Invalid port range: ${start}-${end}`);
    }
    this.start = start;
    this.end = end;
    this.used = new Set();
  }

  allocate() {
    for (let port = this.start; port <= this.end; port += 1) {
      if (!this.used.has(port)) {
        this.used.add(port);
        return port;
      }
    }
    throw new AppError(`No free service ports available (${this.start}-${this.end})`, {
      statusCode: 503,
      code: 'no_ports',
    });
  }

  release(port) {
    this.used.delete(port);
  }
}

function errorMessage(err) {
  if (err && err.expose === false) return 'Internal server error';
  return err?.message || 'Unknown error';
}

export class ServiceManager {
  constructor({
    config,
    caddy,
    store,
    downloader = downloadWithEget,
    logger = console,
    metricsCollector,
    baseEnv = process.env,
    now = () => Date.now(),
  }) {
    this.config = config;
    this.caddy = caddy;
    this.store = store;
    this.downloader = downloader;
    this.logger = logger || console;
    this.metricsCollector = metricsCollector || new MetricsCollector();
    this.baseEnv = baseEnv;
    this.now = now;

    this.ports = new PortAllocator(config.portStart, config.portEnd);
    this.definitions = new Map();
    this.active = new Map();
    this.bootErrors = new Map();
    this.jobs = new Map();
    this.queue = Promise.resolve();
    this.shuttingDown = false;
  }

  runExclusive(fn) {
    const run = this.queue.then(() => fn());
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async deploy(input) {
    const def = validateDefinition(input);
    return this.runExclusive(() => this._deployLocked(def, { persist: true, boot: false }));
  }

  enqueueDeploy(input) {
    const def = validateDefinition(input);
    const job = {
      jobId: randomUUID(),
      route: def.route,
      status: 'queued',
      createdAt: this.now(),
      startedAt: null,
      finishedAt: null,
      service: null,
      error: null,
    };
    this.jobs.set(job.jobId, job);
    this._pruneJobs();

    const run = this.runExclusive(async () => {
      job.status = 'running';
      job.startedAt = this.now();
      try {
        const service = await this._deployLocked(def, { persist: true, boot: false });
        job.status = 'succeeded';
        job.service = service;
      } catch (err) {
        job.status = 'failed';
        job.error = err && err.expose === false ? 'Internal server error' : (err?.message || 'Unknown error');
        job.statusCode = err?.statusCode || 500;
        this.logger.error?.(`[manager] deploy job failed for ${job.route}: ${job.error}`);
      } finally {
        job.finishedAt = this.now();
      }
    });
    run.catch((err) => {
      this.logger.error?.(`[manager] deploy job ${job.jobId} crashed: ${err?.message || err}`);
    });

    return this.getJob(job.jobId);
  }

  _pruneJobs() {
    const cutoff = this.now() - JOB_TTL_MS;
    for (const [id, job] of this.jobs) {
      if (job.finishedAt !== null && job.finishedAt < cutoff) this.jobs.delete(id);
    }
    if (this.jobs.size > MAX_JOBS) {
      const sorted = [...this.jobs.values()].sort((a, b) => a.createdAt - b.createdAt);
      let excess = this.jobs.size - MAX_JOBS;
      for (const job of sorted) {
        if (excess <= 0) break;
        if (job.status === 'queued' || job.status === 'running') continue;
        this.jobs.delete(job.jobId);
        excess -= 1;
      }
    }
  }

  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return { ...job };
  }

  getRoutes() {
    const routes = new Set([
      ...this.definitions.keys(),
      ...this.active.keys(),
      ...this.bootErrors.keys(),
    ]);
    const result = [];
    for (const route of [...routes].sort()) {
      const runtime = this.active.get(route) || null;
      const def = this.definitions.get(route) || runtime?.definition || null;
      const base = {
        route,
        status: 'stopped',
        repo: def?.repo ?? null,
        tag: def?.tag ?? null,
        asset: def?.asset ?? null,
        startCmd: def?.startCmd ?? null,
        env: def?.env ? { ...def.env } : {},
        port: null,
        pid: null,
        restarts: 0,
        startedAt: null,
        createdAt: def?.createdAt ?? null,
        updatedAt: def?.updatedAt ?? null,
        url: route,
      };
      if (runtime) {
        base.status = runtime.proc.status;
        base.port = runtime.port;
        base.pid = runtime.proc.currentPid;
        base.restarts = runtime.proc.restartCount;
        base.startedAt = new Date(runtime.startedAt).toISOString();
      } else if (this.bootErrors.has(route)) {
        base.status = 'error';
        base.error = this.bootErrors.get(route);
      }
      result.push(base);
    }
    return result;
  }

  getMetrics() {
    const routes = new Set([
      ...this.definitions.keys(),
      ...this.active.keys(),
      ...this.bootErrors.keys(),
    ]);
    const rows = [];
    const keepKeys = new Set();
    const nowMs = this.now();

    for (const route of [...routes].sort()) {
      const runtime = this.active.get(route) || null;
      if (runtime) {
        const proc = runtime.proc;
        const status = proc.status;
        const pid = proc.currentPid;
        let sample = null;
        if (status === 'running' && pid) {
          sample = this.metricsCollector.sampleService(route, pid);
          keepKeys.add(`${route}:${pid}`);
        }
        rows.push({
          route,
          status,
          pid: pid ?? null,
          port: runtime.port,
          memoryBytes: sample?.memoryBytes ?? null,
          cpuPercent: sample?.cpuPercent ?? null,
          restarts: proc.restartCount,
          startedAt: new Date(runtime.startedAt).toISOString(),
          uptimeSeconds: Math.max(0, (nowMs - runtime.startedAt) / 1000),
        });
      } else {
        const status = this.bootErrors.has(route) ? 'error' : 'stopped';
        rows.push({
          route,
          status,
          pid: null,
          port: null,
          memoryBytes: null,
          cpuPercent: null,
          restarts: 0,
          startedAt: null,
          uptimeSeconds: 0,
        });
      }
    }

    this.metricsCollector.prune?.(keepKeys);

    let running = 0;
    let restarting = 0;
    let errored = this.bootErrors.size;
    let memoryBytes = 0;
    let cpuPercent = 0;
    for (const row of rows) {
      if (row.status === 'running') running += 1;
      if (row.status === 'restarting') restarting += 1;
      if (this.active.has(row.route)) {
        const status = this.active.get(row.route).proc.status;
        if (status === 'exited' || status === 'stopped') errored += 1;
      }
      if (typeof row.memoryBytes === 'number') memoryBytes += row.memoryBytes;
      if (typeof row.cpuPercent === 'number') cpuPercent += row.cpuPercent;
    }

    const mem = process.memoryUsage();
    return {
      timestamp: new Date(nowMs).toISOString(),
      totals: {
        services: rows.length,
        running,
        restarting,
        error: errored,
        memoryBytes,
        cpuPercent,
      },
      controlPlane: {
        pid: process.pid,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
      },
      uptimeSeconds: process.uptime(),
      services: rows,
    };
  }

  async _deployLocked(def, { persist = true, boot = false } = {}) {
    const config = this.config;
    const route = def.route;
    const slug = routeSlug(route);
    const old = this.active.get(route) || null;
    if (!old && this.active.size >= config.maxServices) {
      throw new ConflictError(`Service limit reached (${config.maxServices}); delete a service first`);
    }

    const existingDef = this.definitions.get(route) || old?.definition || null;
    const isoNow = new Date(this.now()).toISOString();
    const fullDef = boot
      ? {
        ...def,
        createdAt: def.createdAt || existingDef?.createdAt || isoNow,
        updatedAt: def.updatedAt || isoNow,
      }
      : {
        ...def,
        createdAt: existingDef?.createdAt || isoNow,
        updatedAt: isoNow,
      };

    // Each deploy gets its own immutable release directory under the route's
    // slug root. It is never renamed while the process runs, so apps that cache
    // cwd/executable paths at startup keep working.
    const slugRoot = path.join(config.servicesDir, slug);
    const releaseDir = path.join(slugRoot, 'releases', randomUUID());
    const routeId = serviceRouteId(route);

    let port = null;
    let candidate = null;
    let oldRouteConfig = null;
    let routeInstalled = false;
    let routeRemoved = false;
    let newRouteAdded = false;
    let persistAttempted = false;
    let committed = false;

    try {
      try {
        await mkdir(releaseDir, { recursive: true });
      } catch (err) {
        throw new AppError(`Failed to prepare release directory: ${err.message}`, {
          statusCode: 502,
          code: 'fs_error',
        });
      }

      this.logger.log?.(
        `[manager] Deploying ${route} (${def.repo}@${def.tag}, asset=${def.asset}, envKeys=${Object.keys(def.env).length})${boot ? ' [boot]' : ''}`,
      );

      try {
        await this.downloader({
          repo: def.repo,
          tag: def.tag,
          asset: def.asset,
          destDir: releaseDir,
          config,
          logger: this.logger,
        });
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(`Download failed: ${err?.message || err}`, {
          statusCode: 502,
          code: 'download_failed',
        });
      }

      let downloadedEntries;
      try {
        downloadedEntries = await readdir(releaseDir);
      } catch (err) {
        throw new AppError(`Failed to read downloaded files: ${err.message}`, {
          statusCode: 502,
          code: 'download_failed',
        });
      }
      if (downloadedEntries.length === 0) {
        throw new AppError('Download produced no files', { statusCode: 502, code: 'download_failed' });
      }

      port = this.ports.allocate();
      candidate = new SupervisedProcess({
        name: slug,
        command: def.startCmd,
        cwd: releaseDir,
        port,
        env: def.env,
        autoRestart: false,
        logger: this.logger,
        baseEnv: this.baseEnv,
        baseDelayMs: config.restartBaseDelayMs,
        maxDelayMs: config.restartMaxDelayMs,
        stopGraceMs: config.stopGraceMs,
      });
      candidate.start();

      await waitForHealth({
        port,
        timeoutMs: config.healthTimeoutMs,
        intervalMs: config.healthIntervalMs,
        isDead: () => candidate.hasExited(),
        getLogs: () => candidate.getLastLogs(),
      });
      if (candidate.hasExited()) {
        throw new AppError('Service process exited before becoming healthy', {
          statusCode: 502,
          code: 'unhealthy',
        });
      }

      // Switch Caddy route.
      const newRouteConfig = buildServiceRoute(route, port);
      const useUpsert = typeof this.caddy.upsertServiceRoute === 'function';
      try {
        if (old) oldRouteConfig = buildServiceRoute(route, old.port);
        if (useUpsert) {
          await this.caddy.upsertServiceRoute(newRouteConfig);
          routeInstalled = true;
        } else {
          await this.caddy.removeRoute(routeId);
          routeRemoved = true;
          await this.caddy.addServiceRoute(newRouteConfig);
          newRouteAdded = true;
        }
      } catch (err) {
        throw new AppError(`Failed to update Caddy route: ${err?.message || err}`, {
          statusCode: 502,
          code: 'caddy_error',
        });
      }

      // Persist state.
      const nextDefs = new Map(this.definitions);
      nextDefs.set(route, fullDef);
      if (persist) {
        persistAttempted = true;
        try {
          await this.store.save([...nextDefs.values()]);
        } catch (err) {
          throw new AppError(`Failed to persist state: ${err?.message || err}`, {
            statusCode: 502,
            code: 'persist_error',
          });
        }
      }

      // Commit.
      this.definitions = nextDefs;
      this.bootErrors.delete(route);
      candidate.promote({ cwd: releaseDir });
      this.active.set(route, {
        route,
        definition: fullDef,
        port,
        proc: candidate,
        dir: releaseDir,
        rootDir: slugRoot,
        startedAt: this.now(),
      });
      committed = true;

      if (old) {
        try {
          await old.proc.stop({ graceMs: config.stopGraceMs });
        } catch (err) {
          this.logger.warn?.(`[manager] failed to stop previous process for ${route}: ${err?.message || err}`);
        }
        this.ports.release(old.port);
        // Remove only the previous release directory; the shared slug root stays.
        const oldDir = old.dir ? path.resolve(old.dir) : null;
        if (oldDir && oldDir !== path.resolve(releaseDir) && oldDir !== path.resolve(slugRoot)) {
          rm(oldDir, { recursive: true, force: true }).catch((err) => {
            this.logger.warn?.(`[manager] failed to remove previous release directory ${oldDir}: ${err.message}`);
          });
        }
      }

      this.logger.log?.(
        `[manager] Deployed ${route} on port ${port} (${old ? 'replaced previous instance' : 'new service'})`,
      );
      const descriptor = this.getRoutes().find((r) => r.route === route) || null;
      return descriptor;
    } catch (err) {
      if (committed) throw err;

      // Roll back Caddy: remove the new route and restore the old one when possible.
      if (routeInstalled) {
        try {
          if (oldRouteConfig) {
            await this.caddy.upsertServiceRoute(oldRouteConfig);
          } else {
            await this.caddy.removeRoute(routeId);
          }
        } catch (rollbackErr) {
          this.logger.error?.(`[manager] rollback: failed to restore previous Caddy route for ${route}: ${rollbackErr?.message || rollbackErr}`);
        }
      } else {
        if (newRouteAdded) {
          try {
            await this.caddy.removeRoute(routeId);
          } catch (rollbackErr) {
            this.logger.error?.(`[manager] rollback: failed to remove new Caddy route for ${route}: ${rollbackErr?.message || rollbackErr}`);
          }
        }
        if (oldRouteConfig && routeRemoved) {
          try {
            await this.caddy.addServiceRoute(oldRouteConfig);
          } catch (rollbackErr) {
            this.logger.error?.(`[manager] rollback: failed to restore previous Caddy route for ${route}: ${rollbackErr?.message || rollbackErr}`);
          }
        }
      }

      if (candidate) {
        try {
          await candidate.stop({ graceMs: config.stopGraceMs });
        } catch (rollbackErr) {
          this.logger.warn?.(`[manager] rollback: failed to stop candidate for ${route}: ${rollbackErr?.message || rollbackErr}`);
        }
      }

      // Remove only the candidate's release directory; the old release dir is untouched.
      try {
        await rm(releaseDir, { recursive: true, force: true });
      } catch (rollbackErr) {
        this.logger.warn?.(`[manager] rollback: failed to remove candidate release directory ${releaseDir}: ${rollbackErr.message}`);
      }
      // If this was a brand-new service, no old runtime shares the slug root.
      if (!old && !this.active.has(route)) {
        try {
          await rm(slugRoot, { recursive: true, force: true });
        } catch (rollbackErr) {
          this.logger.warn?.(`[manager] rollback: failed to remove service root ${slugRoot}: ${rollbackErr.message}`);
        }
      }

      if (port !== null) {
        this.ports.release(port);
        port = null;
      }

      if (persistAttempted) {
        try {
          await this.store.save([...this.definitions.values()]);
        } catch {
          // best effort only
        }
      }

      throw err;
    }
  }

  async remove(rawRoute) {
    const route = normalizeRouteParam(rawRoute);
    return this.runExclusive(async () => {
      const runtime = this.active.get(route) || null;
      const def = this.definitions.get(route) || null;
      if (!runtime && !def) {
        throw new NotFoundError(`Service ${route} not found`);
      }

      if (runtime) {
        try {
          await this.caddy.removeRoute(serviceRouteId(route));
        } catch (err) {
          throw new AppError(`Failed to remove Caddy route for ${route}: ${err?.message || err}`, {
            statusCode: 502,
            code: 'caddy_error',
          });
        }
        try {
          await runtime.proc.stop({ graceMs: this.config.stopGraceMs });
        } catch (err) {
          this.logger.warn?.(`[manager] failed to stop process for ${route}: ${err?.message || err}`);
        }
        this.ports.release(runtime.port);
        const dirToRemove = runtime.rootDir || runtime.dir;
        try {
          await rm(dirToRemove, { recursive: true, force: true });
        } catch (err) {
          this.logger.warn?.(`[manager] failed to remove service directory ${dirToRemove}: ${err.message}`);
        }
        this.active.delete(route);
        this.bootErrors.delete(route);
      } else {
        this.bootErrors.delete(route);
      }

      const nextDefs = new Map(this.definitions);
      nextDefs.delete(route);
      if (def) {
        try {
          await this.store.save([...nextDefs.values()]);
        } catch (err) {
          throw new AppError(`Removed local service but failed to persist state: ${err?.message || err}`, {
            statusCode: 502,
            code: 'persist_error',
          });
        }
      }
      this.definitions = nextDefs;
      this.logger.log?.(`[manager] Removed ${route}`);
      return { deleted: true, route };
    });
  }

  async rehydrate() {
    return this.runExclusive(async () => {
      const rawRoutes = await this.store.load();
      if (!Array.isArray(rawRoutes)) {
        throw new Error('State store returned an invalid routes list');
      }

      const normalized = new Map();
      for (const raw of rawRoutes) {
        if (!isPlainObject(raw)) {
          this.logger.warn?.('[manager] Skipping invalid stored service entry (not an object)');
          continue;
        }
        let core;
        try {
          core = validateDefinition(raw);
        } catch (err) {
          this.logger.warn?.(`[manager] Skipping invalid stored service definition: ${err?.message || err}`);
          continue;
        }
        const isoNow = new Date(this.now()).toISOString();
        const createdAt = typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
          ? raw.createdAt
          : isoNow;
        const updatedAt = typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
          ? raw.updatedAt
          : createdAt;
        if (normalized.has(core.route)) {
          this.logger.warn?.(`[manager] Duplicate stored service for ${core.route}; keeping the last definition`);
        }
        normalized.set(core.route, { ...core, createdAt, updatedAt });
      }

      this.active = new Map();
      this.bootErrors = new Map();
      this.definitions = normalized;
      const total = normalized.size;

      for (const [route, def] of normalized) {
        if (this.active.size >= this.config.maxServices) {
          const msg = `Service limit reached (${this.config.maxServices}); not restored`;
          this.bootErrors.set(route, msg);
          this.logger.error?.(`[manager] boot: ${route}: ${msg}`);
          continue;
        }
        try {
          await this._deployLocked(def, { persist: false, boot: true });
        } catch (err) {
          const msg = errorMessage(err);
          this.bootErrors.set(route, msg);
          this.logger.error?.(`[manager] boot failed for ${route}: ${msg}`);
        }
      }

      const summary = {
        total,
        restored: this.active.size,
        failed: this.bootErrors.size,
      };
      this.logger.log?.(
        `[manager] Rehydrate complete: ${summary.restored}/${summary.total} restored, ${summary.failed} failed`,
      );
      return summary;
    });
  }

  async shutdown() {
    this.shuttingDown = true;
    try {
      await this.queue;
    } catch {
      // queue errors are already handled per-job
    }
    const runtimes = [...this.active.values()];
    await Promise.allSettled(
      runtimes.map((runtime) => runtime.proc.stop({ graceMs: this.config.stopGraceMs })),
    );
    this.active.clear();
  }
}
