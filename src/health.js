import http from 'node:http';
import { AppError } from './errors.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatLogs(getLogs) {
  try {
    const logs = typeof getLogs === 'function' ? getLogs() : [];
    if (!Array.isArray(logs) || logs.length === 0) return '';
    return `\nLast output:\n${logs.slice(-8).join('\n')}`;
  } catch {
    return '';
  }
}

function probeOnce({ host, port, path: probePath, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let req = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        req?.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };

    try {
      req = http.request(
        {
          host,
          port,
          path: probePath,
          method: 'GET',
          headers: { Connection: 'close' },
          agent: false,
        },
        (res) => {
          res.resume();
          res.on('end', () => {
            const statusCode = res.statusCode ?? 0;
            finish({ ok: statusCode < 500, statusCode });
          });
          res.on('error', (err) => finish({ ok: false, error: err.message }));
          res.on('aborted', () => finish({ ok: false, error: 'response aborted' }));
        },
      );
    } catch (err) {
      finish({ ok: false, error: err?.message || String(err) });
      return;
    }

    req.on('error', (err) => finish({ ok: false, error: err?.message || String(err) }));
    timer = setTimeout(() => {
      finish({ ok: false, error: `probe timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    req.end();
  });
}

export async function waitForHealth({
  port,
  path: rawPath = '/',
  host = '127.0.0.1',
  timeoutMs,
  intervalMs,
  isDead = () => false,
  getLogs = () => [],
}) {
  const probePath = typeof rawPath === 'string' && rawPath.startsWith('/') ? rawPath : `/${rawPath || ''}`;
  const deadline = Date.now() + timeoutMs;
  let lastResult = 'no probe completed';

  const deadError = () => new AppError(
    `Service process exited before becoming healthy${formatLogs(getLogs)}`,
    { statusCode: 502, code: 'unhealthy' },
  );
  const timeoutError = () => new AppError(
    `Health check timed out after ${timeoutMs}ms (last status/error: ${lastResult})${formatLogs(getLogs)}`,
    { statusCode: 504, code: 'health_timeout' },
  );

  for (;;) {
    if (isDead()) throw deadError();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError();

    const probeTimeout = Math.max(1, Math.min(2000, remaining));
    const result = await probeOnce({ host, port, path: probePath, timeoutMs: probeTimeout });

    if (isDead()) throw deadError();
    if (result.ok) return { statusCode: result.statusCode };
    lastResult = result.error ? result.error : `HTTP ${result.statusCode}`;

    const left = deadline - Date.now();
    if (left <= 0) throw timeoutError();
    await sleep(Math.min(intervalMs, left));
  }
}
