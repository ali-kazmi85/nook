import { createDb, requireDatabaseUrl } from './client';
import { migrateDb } from './migrate';

const handle = createDb(requireDatabaseUrl());
try {
  await migrateDb(handle);
  console.log(`db:migrate: migrations applied (${handle.driver})`);
} finally {
  await handle.close();
}
