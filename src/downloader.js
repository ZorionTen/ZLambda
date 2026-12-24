import { execFile } from 'node:child_process';
import { mkdir, readdir, rename, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';

export function buildEgetArgs({ repo, tag, asset, destDir }) {
  return [
    repo,
    '--to',
    destDir,
    '--file=*',
    '--all',
    '--quiet',
    ...(asset === 'source' ? ['--source'] : [`--asset=${asset}`]),
    ...(tag && tag !== 'latest' ? [`--tag=${tag}`] : []),
  ];
}

function runExecFile(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function tail(text, max = 1500) {
  if (!text) return '';
  const cleaned = String(text).trim();
  if (cleaned.length <= max) return cleaned;
  return cleaned.slice(cleaned.length - max);
}

async function flattenSourceDirectory(destDir, logger) {
  let top;
  try {
    top = await readdir(destDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if (top.length !== 1 || !top[0].isDirectory()) return;
  const nestedDir = path.join(destDir, top[0].name);
  const children = await readdir(nestedDir);
  for (const child of children) {
    const from = path.join(nestedDir, child);
    const to = path.join(destDir, child);
    try {
      await rename(from, to);
    } catch (err) {
      if (err.code === 'ENOENT') continue; // entry disappeared in a race
      throw err;
    }
  }
  try {
    await rmdir(nestedDir);
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTEMPTY') {
      logger.warn?.(`[download] could not remove source directory ${nestedDir}: ${err.message}`);
    }
  }
}

export async function downloadWithEget({ repo, tag, asset, destDir, config, logger = console }) {
  await mkdir(destDir, { recursive: true });
  const args = buildEgetArgs({ repo, tag, asset, destDir });
  const env = {
    ...process.env,
    ...(config.githubToken ? { GITHUB_TOKEN: config.githubToken } : {}),
  };

  try {
    await runExecFile(config.egetBin, args, {
      env,
      timeout: config.downloadTimeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 2 * 1024 * 1024,
    });
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new AppError(`Download failed: eget binary not found at ${config.egetBin}`, {
        statusCode: 502,
        code: 'download_failed',
      });
    }
    if (err.killed === true || err.code === 'ETIMEDOUT') {
      throw new AppError(`Download timed out after ${config.downloadTimeoutMs}ms (${repo}@${tag})`, {
        statusCode: 502,
        code: 'download_failed',
      });
    }
    const detail = tail(err.stderr) || tail(err.stdout) || tail(err.message) || `exit code ${err.code}`;
    throw new AppError(`Download failed for ${repo}@${tag}: ${detail}`, {
      statusCode: 502,
      code: 'download_failed',
    });
  }

  if (asset === 'source') {
    try {
      await flattenSourceDirectory(destDir, logger);
    } catch (err) {
      throw new AppError(`Download failed while extracting source archive for ${repo}@${tag}: ${err.message}`, {
        statusCode: 502,
        code: 'download_failed',
      });
    }
  }

  let entries;
  try {
    entries = await readdir(destDir);
  } catch (err) {
    throw new AppError(`Download failed: could not read destination directory: ${err.message}`, {
      statusCode: 502,
      code: 'download_failed',
    });
  }
  if (entries.length === 0) {
    throw new AppError('Download produced no files', { statusCode: 502, code: 'download_failed' });
  }
  return { fileCount: entries.length };
}
