import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

function validateStateShape(data, source) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1 || !Array.isArray(data.routes)) {
    throw new Error(`Invalid state in ${source}: expected { "version": 1, "routes": [...] }`);
  }
  return data.routes;
}

export class FileStateStore {
  constructor({ filePath, logger = console } = {}) {
    if (!filePath) throw new Error('FileStateStore requires a filePath');
    this.filePath = filePath;
    this.logger = logger || console;
  }

  async load() {
    let text;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw new Error(`Failed to read state file ${this.filePath}: ${err.message}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new Error(`Invalid state file ${this.filePath}: not valid JSON (${err.message})`);
    }
    return validateStateShape(data, `state file ${this.filePath}`);
  }

  async save(routes) {
    if (!Array.isArray(routes)) {
      throw new Error('State routes must be an array');
    }
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const payload = `${JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), routes }, null, 2)}\n`;
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, this.filePath);
    } catch (err) {
      try {
        await unlink(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw new Error(`Failed to write state file ${this.filePath}: ${err.message}`);
    }
  }
}
