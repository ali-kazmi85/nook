// Assembles a Vercel Build Output API v3 directory (.vercel/output) from the
// built workspaces: static assets from apps/web/dist and the api function from
// apps/api/dist. Run by `pnpm build:vercel` (the Vercel build command).
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const out = new URL('.vercel/output/', root);
const apiFunc = new URL('functions/api.func/', out);

/** @type {(url: URL, data: unknown) => Promise<void>} */
const writeJson = (url, data) => writeFile(url, `${JSON.stringify(data, null, 2)}\n`);

await rm(out, { recursive: true, force: true });
await cp(new URL('apps/web/dist/', root), new URL('static/', out), { recursive: true });

await mkdir(apiFunc, { recursive: true });
await cp(new URL('apps/api/dist/vercel.mjs', root), new URL('index.mjs', apiFunc));
await writeJson(new URL('.vc-config.json', apiFunc), {
  runtime: 'nodejs24.x',
  handler: 'index.mjs',
  launcherType: 'Nodejs',
  shouldAddHelpers: false,
  supportsResponseStreaming: true,
});

await writeJson(new URL('config.json', out), {
  version: 3,
  routes: [
    { handle: 'filesystem' },
    { src: '^/api(?:/.*)?$', dest: '/api' },
    { src: '^/(.*)$', dest: '/index.html' },
  ],
});

console.log('Wrote .vercel/output');
