#!/usr/bin/env node
import { AuthService, PostgresUserStore } from '../src/auth.js';

async function main() {
  const [email, password] = process.argv.slice(2);
  if (!email || !password) {
    console.error('Usage: node scripts/add-user.js <email> <password>');
    console.error('Requires DATABASE_URL to point at the ZLambda PostgreSQL database.');
    process.exit(1);
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }
  const auth = new AuthService({
    store: new PostgresUserStore({ connectionString }),
    logger: console,
  });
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
