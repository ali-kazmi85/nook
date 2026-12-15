import { createDb } from './client';
import { deployMigrationDecision, deployMigrationPlan, migrationFailure } from './deploy-migration';
import { migrateDb } from './migrate';

// Run last by `pnpm build:vercel`. Exits non-zero on failure so a deploy never
// ships code whose schema didn't apply (ADR-010). Every error goes through
// migrationFailure: Node's default dump of an uncaught error could print the
// database URL (e.g. a driver error, or a pool 'error' event).
const plan = deployMigrationPlan(process.env);
console.log(deployMigrationDecision(plan));
if (plan.action === 'fail') process.exit(1);
if (plan.action === 'migrate') {
  const fail = (error: unknown) => {
    console.error(migrationFailure(error, plan.url));
    process.exit(1);
  };
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  try {
    const handle = createDb(plan.url);
    try {
      await migrateDb(handle);
      console.log(`db migrations: applied (${handle.driver})`);
    } finally {
      await handle.close();
    }
  } catch (error) {
    fail(error);
  }
}
