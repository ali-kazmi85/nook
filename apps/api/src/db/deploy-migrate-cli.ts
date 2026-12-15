import { createDb } from './client';
import { deployMigrationDecision, deployMigrationPlan } from './deploy-migration';
import { migrateDb } from './migrate';

// Run by `pnpm build:vercel`. Exits non-zero on failure so a deploy never ships
// code whose schema didn't apply (ADR-010).
const plan = deployMigrationPlan(process.env);
console.log(deployMigrationDecision(plan));
if (plan.action === 'fail') process.exit(1);
if (plan.action === 'migrate') {
  const handle = createDb(plan.url);
  try {
    await migrateDb(handle);
    console.log(`db migrations: applied (${handle.driver})`);
  } finally {
    await handle.close();
  }
}
