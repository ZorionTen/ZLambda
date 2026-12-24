import { FileStateStore } from './file-store.js';
import { GistStateStore } from './gist-store.js';

export function createStateStore(config, { logger = console, fetchImpl = globalThis.fetch } = {}) {
  const backend = config?.stateBackend;
  if (backend === 'file') {
    return new FileStateStore({ filePath: config.stateFile, logger });
  }
  if (backend === 'gist') {
    return new GistStateStore({
      token: config.githubToken,
      gistId: config.gistId,
      filename: config.gistFilename,
      logger,
      fetchImpl,
    });
  }
  throw new Error(`Unsupported state backend: ${JSON.stringify(backend)}`);
}
