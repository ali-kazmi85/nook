// Assembles a Vercel Build Output API v3 directory (.vercel/output) from the
// built workspaces: static assets from apps/web/dist, the REST function and the
// WebSocket gateway function from apps/api/dist. Run by `pnpm build:vercel`.
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const out = new URL('.vercel/output/', root);

/** @type {(url: URL, data: unknown) => Promise<void>} */
const writeJson = (url, data) => writeFile(url, `${JSON.stringify(data, null, 2)}\n`);

/** @type {(name: string, bundle: string, config?: Record<string, unknown>) => Promise<void>} */
async function writeFunction(name, bundle, config = {}) {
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

await rm(out, { recursive: true, force: true });
await cp(new URL('apps/web/dist/', root), new URL('static/', out), { recursive: true });

await writeFunction('api', 'vercel.mjs');
// ADR-003: Hobby closes connections at 300 s; the gateway rotates at ~280 s.
await writeFunction('api/sync', 'vercel-sync.mjs', { maxDuration: 300 });

await writeJson(new URL('config.json', out), {
  version: 3,
  routes: [
    { handle: 'filesystem' },
    { src: '^/api/sync/[^/]+/?$', dest: '/api/sync' },
    { src: '^/api(?:/.*)?$', dest: '/api' },
    { src: '^/(.*)$', dest: '/index.html' },
  ],
});

console.log('Wrote .vercel/output');
