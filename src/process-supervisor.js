import { spawn } from 'node:child_process';

const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LD_LIBRARY_PATH',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

const MAX_LINE_LENGTH = 500;
const MAX_LOG_LINES = 12;

export function buildServiceEnv(extraEnv = {}, port, baseEnv = process.env) {
  const env = {};
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  for (const key of ENV_ALLOWLIST) {
    if (typeof source[key] === 'string') env[key] = source[key];
  }
  if (!env.HOME) env.HOME = '/tmp';

  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (typeof value !== 'string') continue;
      Object.defineProperty(env, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  env.PORT = String(port);
  env.HOST = '127.0.0.1';
  env.HOSTNAME = '127.0.0.1';
  env.BIND_HOST = '127.0.0.1';
  return env;
}

function killGroup(child, signal, logger) {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch (err) {
    if (err?.code !== 'ESRCH' && err?.code !== 'EPERM') {
      logger?.warn?.(`[svc] process.kill(-${pid}, ${signal}) failed: ${err?.message || err}`);
    }
    if (err?.code === 'EPERM') {
      // Group exists but is not ours (unlikely); try the direct pid as a fallback.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // process already gone or cannot be signalled
  }
}

function waitForChildClose(child, timeoutMs) {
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

export class SupervisedProcess {
  constructor({
    name,
    command,
    cwd,
    port,
    env = {},
    autoRestart = false,
    logger = console,
    baseEnv = process.env,
    baseDelayMs = 500,
    maxDelayMs = 30000,
    stopGraceMs = 5000,
    stableMs = 30000,
  }) {
    this.name = name;
    this.command = command;
    this.cwd = cwd;
    this.port = port;
    this.env = env || {};
    this.autoRestart = Boolean(autoRestart);
    this.logger = logger || console;
    this.baseEnv = baseEnv;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.stopGraceMs = stopGraceMs;
    this.stableMs = stableMs;

    this.state = 'stopped';
    this.child = null;
    this.startedAt = null;
    this.restartCount = 0;
    this.consecutiveFailures = 0;
    this.stopRequested = false;
    this.lastLogs = [];
    this.restartTimer = null;
    this.stableTimer = null;
    this._stopPromise = null;
  }

  get status() {
    return this.state;
  }

  get pid() {
    return this.currentPid;
  }

  get currentPid() {
    const child = this.child;
    if (!child) return null;
    if (child.exitCode !== null || child.signalCode !== null) return null;
    return child.pid ?? null;
  }

  hasExited() {
    if (this.state === 'stopped' || this.state === 'exited') return true;
    if (!this.child) return true;
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  getLastLogs() {
    return [...this.lastLogs];
  }

  _recordLine(line) {
    const truncated = line.length > MAX_LINE_LENGTH ? line.slice(0, MAX_LINE_LENGTH) : line;
    this.lastLogs.push(truncated);
    while (this.lastLogs.length > MAX_LOG_LINES) this.lastLogs.shift();
    return truncated;
  }

  _log(line) {
    const entry = this._recordLine(line);
    (this.logger.log || this.logger.info)?.call(this.logger, `[svc:${this.name}] ${entry}`);
  }

  _logError(line) {
    const entry = this._recordLine(line);
    (this.logger.error || this.logger.log)?.call(this.logger, `[svc:${this.name}] ${entry}`);
  }

  start() {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return; // already running
    }
    this.stopRequested = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }

    const child = spawn(this.command, {
      cwd: this.cwd,
      env: buildServiceEnv(this.env, this.port, this.baseEnv),
      shell: true,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.state = 'running';
    this.startedAt = Date.now();

    let closed = false;
    const attachPipe = (stream, onLine) => {
      if (!stream) return;
      let buffer = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          onLine(line);
        }
        if (buffer.length > 8192) {
          onLine(buffer);
          buffer = '';
        }
      });
      stream.on('end', () => {
        if (buffer.length > 0) {
          const line = buffer.replace(/\r$/, '');
          buffer = '';
          onLine(line);
        }
      });
      stream.on('error', () => {
        // ignore stream errors from a dying child
      });
    };

    attachPipe(child.stdout, (line) => this._log(line));
    attachPipe(child.stderr, (line) => this._logError(line));

    child.on('error', (err) => {
      this._logError(`process error: ${err?.message || err}`);
      if (closed) return;
      if (child.pid === undefined) {
        closed = true;
        this._handleClose(child);
      }
    });

    child.on('close', () => {
      if (closed) return;
      closed = true;
      this._handleClose(child);
    });

    if (this.stableMs > 0) {
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        this.consecutiveFailures = 0;
      }, this.stableMs);
      this.stableTimer.unref?.();
    }
  }

  _handleClose(child) {
    if (this.child !== child) return;
    this.child = null;
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }

    if (this.stopRequested) {
      this.state = 'stopped';
      return;
    }

    if (this.autoRestart) {
      this.state = 'restarting';
      this.restartCount += 1;
      const exponent = Math.min(this.consecutiveFailures, 20);
      const delay = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** exponent);
      this.consecutiveFailures += 1;
      this._log(`process exited; restarting in ${delay}ms (restart #${this.restartCount})`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.autoRestart && !this.stopRequested) this.start();
      }, delay);
      this.restartTimer.unref?.();
    } else {
      this.state = 'exited';
    }
  }

  promote({ cwd } = {}) {
    this.autoRestart = true;
    if (typeof cwd === 'string' && cwd !== '') this.cwd = cwd;
    this.consecutiveFailures = 0;
    if (this.stopRequested) return;
    if (!this.child && (this.state === 'exited' || this.state === 'stopped')) {
      this.start();
    }
  }

  stop({ graceMs = this.stopGraceMs } = {}) {
    if (this._stopPromise) return this._stopPromise;
    this._stopPromise = this._doStop(graceMs).catch(() => {});
    return this._stopPromise;
  }

  async _doStop(graceMs) {
    this.autoRestart = false;
    this.stopRequested = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }

    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.state = 'stopped';
      return;
    }

    this.state = 'stopping';
    const closedPromise = waitForChildClose(child, graceMs);
    killGroup(child, 'SIGTERM', this.logger);
    const exited = await closedPromise;
    if (!exited) {
      const forcedPromise = waitForChildClose(child, 2000);
      killGroup(child, 'SIGKILL', this.logger);
      await forcedPromise;
    }
    this.state = 'stopped';
  }
}
