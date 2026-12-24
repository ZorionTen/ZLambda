#!/usr/bin/env node
import path from 'node:path';
import {
  AuthService,
  FileAuthBackend,
  GoogleSheetsClient,
  GoogleSheetsUserStore,
  JsonUserStore,
} from '../src/auth.js';

async function main() {
  const [email, password] = process.argv.slice(2);
  if (!email || !password) {
    console.error('Usage: node scripts/add-user.js <email> <password>');
    console.error('File backend: STATE_DIR=... or AUTH_FILE=... (default STATE_DIR/auth.json, STATE_DIR=/tmp/zlambda).');
    console.error('Google Sheets backend: GOOGLE_SHEET_ID=... GOOGLE_SERVICE_ACCOUNT_JSON=...');
    process.exit(1);
  }
  const sheetId = (process.env.GOOGLE_SHEET_ID || '').trim();
  const serviceAccountJson = (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  if ((sheetId !== '') !== (serviceAccountJson !== '')) {
    console.error('GOOGLE_SHEET_ID and GOOGLE_SERVICE_ACCOUNT_JSON must be set together');
    process.exit(1);
  }
  const stateBackend = (process.env.STATE_BACKEND || 'file').trim() || 'file';
  if (stateBackend === 'gist' && !(sheetId && serviceAccountJson)) {
    console.error('GOOGLE_SHEET_ID and GOOGLE_SERVICE_ACCOUNT_JSON are required when STATE_BACKEND=gist');
    process.exit(1);
  }
  const usersTab = (process.env.GOOGLE_SHEET_USERS_TAB || '').trim() || 'Users';
  const sessionsTab = (process.env.GOOGLE_SHEET_SESSIONS_TAB || '').trim() || 'Sessions';

  let store;
  if (sheetId && serviceAccountJson) {
    const client = new GoogleSheetsClient({
      serviceAccountJson,
      spreadsheetId: sheetId,
      usersTab,
      sessionsTab,
    });
    store = new GoogleSheetsUserStore({ client, usersTab, sessionsTab });
  } else {
    const stateDir = (process.env.STATE_DIR || '').trim()
      ? path.resolve(process.env.STATE_DIR)
      : '/tmp/zlambda';
    const authFile = (process.env.AUTH_FILE || '').trim()
      ? path.resolve(process.env.AUTH_FILE)
      : path.join(stateDir, 'auth.json');
    store = new JsonUserStore({ backend: new FileAuthBackend({ filePath: authFile }) });
  }

  const auth = new AuthService({ store, logger: console });
  try {
    await auth.init();
    const result = await auth.seedUser({ email, password });
    if (result.created) {
      console.log(`[auth] Created user ${result.user.email}`);
    } else {
      console.log(`[auth] User ${result.user.email} already exists; password was not changed`);
    }
  } finally {
    try {
      await auth.close();
    } catch {
      // ignore close errors
    }
  }
}

main().catch((err) => {
  console.error(`[auth] Failed: ${err?.message || err}`);
  process.exit(1);
});
