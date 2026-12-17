// Assembles a Vercel Build Output API v3 directory (.vercel/output) from the
// built workspaces: static assets from apps/web/dist and the functions from
// apps/api/dist, as planned by vercel-output-plan.mjs. Run by `pnpm build:vercel`.
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { outputPlan, syncGatewayDecision } from './vercel-output-plan.mjs';

const root = new URL('../', import.meta.url);
const out = new URL('.vercel/output/', root);
const plan = outputPlan(process.env);
console.log(syncGatewayDecision(process.env));

/** @type {(url: URL, data: unknown) => Promise<void>} */
const writeJson = (url, data) => writeFile(url, `${JSON.stringify(data, null, 2)}\n`);

await rm(out, { recursive: true, force: true });
await cp(new URL('apps/web/dist/', root), new URL('static/', out), { recursive: true });

for (const { name, bundle, config } of plan.functions) {
  const dir = new URL(`functions/${name}.func/`, out);
  await mkdir(dir, { recursive: true });
  await cp(new URL(`apps/api/dist/${bundle}`, root), new URL('index.mjs', dir));
  await writeJson(new URL('.vc-config.json', dir), {
    runtime: 'nodejs24.x',
    handler: 'index.mjs',
    launcherType: 'Nodejs',
    shouldAddHelpers: false,
    supportsResponseStreaming: true,
    ...config,
  });
}

await writeJson(new URL('config.json', out), {
  version: 3,
  routes: plan.routes,
  crons: plan.crons,
});

console.log(`Wrote .vercel/output (${plan.functions.map((f) => f.name).join(', ')})`);
