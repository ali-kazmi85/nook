import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The preview e2e's build-chain check (#166): before a preview push, the coordinator and
 * the builder skip the step if the branch changes any file the Vercel install and build
 * run with the preview's credentials. These tests keep the pathspec the same in every
 * file that states it, and covering what the build runs today.
 */
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const DOCS = ['.claude/skills/next-task/SKILL.md', '.claude/agents/builder.md', 'docs/factory.md'];
const CHECK = /`(git diff --name-only origin\/main\.\.\.HEAD -- vercel\.json [^`]+)`/;

function pathspecs(doc: string): string[] {
  const command = CHECK.exec(read(doc))?.[1];
  if (!command) throw new Error(`${doc} states no build-chain check`);
  const specs = command.split(' -- ')[1]?.split(' ') ?? [];
  return specs.map((p) => p.replace(/^'|'$/g, ''));
}

/** Whether a repo path falls under one of the pathspecs (a file, a folder or a `*` glob). */
function covered(path: string, specs: string[]): boolean {
  return specs.some((spec) =>
    spec.includes('*')
      ? new RegExp(`^${spec.replace(/[.]/g, '\\.').replace('*', '[^/]+')}$`).test(path)
      : path === spec || path.startsWith(`${spec}/`),
  );
}

describe('the build-chain check of the preview e2e (#166)', () => {
  it('is the same in the skill, the builder and the factory docs', () => {
    const [first, ...rest] = DOCS.map(pathspecs);
    for (const specs of rest) expect(specs).toEqual(first);
  });

  it('covers every file the Vercel install and build run today', () => {
    const specs = pathspecs(DOCS[0] ?? '');
    const vercel = JSON.parse(read('vercel.json')) as {
      installCommand: string;
      buildCommand: string;
    };
    expect(vercel).toMatchObject({
      installCommand: 'pnpm install --frozen-lockfile',
      buildCommand: 'pnpm build:vercel',
    });
    const root = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const buildVercel = root.scripts['build:vercel'] ?? '';
    const ran = [
      'vercel.json',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'apps/web/package.json',
      'apps/api/package.json',
      'packages/shared/package.json',
      'apps/web/vite.config.ts',
      ...[...buildVercel.matchAll(/node (scripts\/[\w.-]+\.mjs)/g)].map((m) => m[1] ?? ''),
      ...[
        ...read('apps/web/vite.config.ts').matchAll(/'\.\.\/\.\.\/(scripts\/[\w.-]+\.mjs)'/g),
      ].map((m) => m[1] ?? ''),
      ...[...read('scripts/vercel-output.mjs').matchAll(/from '\.\/([\w.-]+\.mjs)'/g)].map(
        (m) => `scripts/${m[1]}`,
      ),
      ...[...read('scripts/vercel-output-plan.mjs').matchAll(/from '\.\/([\w.-]+\.mjs)'/g)].map(
        (m) => `scripts/${m[1]}`,
      ),
    ];
    const api = JSON.parse(read('apps/api/package.json')) as { scripts: Record<string, string> };
    for (const [, script] of buildVercel.matchAll(/--filter @nook\/api ([\w:-]+)/g)) {
      const file = /tsx (src\/[\w/.-]+\.ts)/.exec(api.scripts[script ?? ''] ?? '')?.[1];
      expect(file, `@nook/api ${script} runs a file`).toBeDefined();
      ran.push(`apps/api/${file}`, 'apps/api/drizzle/0000_init.sql');
    }
    expect(ran).toContain('scripts/vercel-output.mjs');
    expect(ran).toContain('apps/api/src/db/deploy-migrate-cli.ts');
    for (const path of ran) expect(covered(path, specs), path).toBe(true);
  });
});
