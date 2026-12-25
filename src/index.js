import { loadConfig } from './config.js';
import { CaddyClient, writeInitialConfig, spawnCaddy, stopCaddy } from './caddy.js';
import { createStateStore } from './state/index.js';
import { ServiceManager } from './service-manager.js';
import { startControlServer } from './control-server.js';
import { createAuthService } from './auth.js';
import { createFirestoreClient } from './firestore.js';
import { DatabaseManager } from './database-manager.js';
import { DbTelemetry } from './db-telemetry.js';
import { FirestoreCompat } from './firestore-compat.js';

async function main() {
  const logger = console;
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    logger.error(`[zlambda] Configuration error: ${err?.message || err}`);
    process.exit(1);
    return;
  }

  let caddyProc = null;
  let manager = null;
  let control = null;
  let auth = null;
  let databases = null;
  let shuttingDown = false;
  let booting = true;

  async function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    const exitCode = Number.isInteger(code) ? code : 0;
    logger.log('[zlambda] Shutting down...');
    try {
      if (control) await control.close();
    } catch (err) {
      logger.warn?.(`[zlambda] control server close error: ${err?.message || err}`);
    }
    try {
      if (manager) await manager.shutdown();
    } catch (err) {
      logger.warn?.(`[zlambda] service manager shutdown error: ${err?.message || err}`);
    }
    try {
      if (databases) await databases.close();
    } catch (err) {
      logger.warn?.(`[zlambda] databases close error: ${err?.message || err}`);
    }
    try {
      if (auth) await auth.close();
    } catch (err) {
      logger.warn?.(`[zlambda] auth close error: ${err?.message || err}`);
    }
    try {
      await stopCaddy(caddyProc, { timeoutMs: 5000, logger });
    } catch (err) {
      logger.warn?.(`[zlambda] caddy stop error: ${err?.message || err}`);
    }
    process.exit(exitCode);
  }

  const onSignal = (signal) => {
    logger.log?.(`[zlambda] Received ${signal}`);
    shutdown(0).catch(() => process.exit(0));
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.error?.(`[zlambda] Unhandled rejection: ${reason?.stack || reason}`);
  });

  try {
    const configPath = await writeInitialConfig(config);
    caddyProc = await spawnCaddy({ config, configPath, logger });
    caddyProc.on('exit', (code, signal) => {
      if (shuttingDown || booting) return;
      logger.error?.(`[zlambda] Fatal: Caddy exited unexpectedly (code=${code}, signal=${signal}); shutting down`);
      shutdown(1).catch(() => process.exit(1));
    });

    const caddy = new CaddyClient({
      baseUrl: config.caddyAdminUrl,
      controlPort: config.controlPort,
    });
    await caddy.waitReady(config.caddyReadyTimeoutMs);

    const telemetry = new DbTelemetry({
      ttlMs: config.dbCacheTtlMs,
      maxEntries: config.dbCacheMaxEntries,
    });
    const firestore = createFirestoreClient(config, {
      logger,
      onRequest: (event) => telemetry.recordFirestore(event.kind),
    });
    auth = createAuthService(config, { logger, firestore });
    await auth.init();
    if (config.bootstrapEmail && config.bootstrapPassword) {
      const seeded = await auth.seedUser({
        email: config.bootstrapEmail,
        password: config.bootstrapPassword,
      });
      if (seeded.created) {
        logger.log?.(`[auth] Seeded bootstrap user ${seeded.user.email}`);
      } else {
        logger.log?.('[auth] Bootstrap user already exists');
      }
    }

    databases = new DatabaseManager({ config, firestore, logger, telemetry });
    await databases.init();
    const firestoreCompat = new FirestoreCompat({ firestore, logger });
    const store = createStateStore(config, { logger });
    manager = new ServiceManager({ config, caddy, store, logger });
    control = await startControlServer({
      config,
      manager,
      auth,
      databases,
      firestore,
      firestoreCompat,
      logger,
    });
    await caddy.ensureControlRoutes();

    logger.log?.(`[zlambda] Control plane listening on http://${config.controlHost}:${config.controlPort}`);
    logger.log?.(`[zlambda] Public URL: ${config.publicUrl}`);
    logger.log?.(`[zlambda] MCP endpoint: ${config.publicUrl}/mcp`);

    const summary = await manager.rehydrate();
    logger.log?.(
      `[zlambda] Rehydrated ${summary.restored}/${summary.total} services (${summary.failed} failed)`,
    );
    booting = false;
    if (caddyProc.exitCode !== null || caddyProc.signalCode !== null) {
      await shutdown(1);
      return;
    }
  } catch (err) {
    booting = false;
    logger.error?.(`[zlambda] Boot failed: ${err?.stack || err}`);
    await shutdown(1);
    return;
  }
}

main().catch((err) => {
  console.error(`[zlambda] Fatal error: ${err?.stack || err}`);
  process.exit(1);
});
