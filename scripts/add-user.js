#!/usr/bin/env node
import { AuthService, FirestoreUserStore } from '../src/auth.js';
import { FirestoreClient } from '../src/firestore.js';

async function main() {
  const [email, password] = process.argv.slice(2);
  if (!email || !password) {
    console.error('Usage: node scripts/add-user.js <email> <password>');
    console.error('Requires FIREBASE_PROJECT_ID and FIREBASE_SERVICE_ACCOUNT_JSON (optional FIRESTORE_DATABASE_ID, default (default)).');
    process.exit(1);
  }
  const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  const serviceAccountJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!projectId) {
    console.error('FIREBASE_PROJECT_ID is required');
    process.exit(1);
  }
  if (!serviceAccountJson) {
    console.error('FIREBASE_SERVICE_ACCOUNT_JSON is required');
    process.exit(1);
  }
  const databaseId = (process.env.FIRESTORE_DATABASE_ID || '').trim() || '(default)';
  const firestore = new FirestoreClient({ serviceAccountJson, projectId, databaseId });
  const auth = new AuthService({ store: new FirestoreUserStore({ firestore }), logger: console });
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
