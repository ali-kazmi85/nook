import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The preview e2e's build-chain check (#166): before a preview push, the coordinator and
 * the builder skip the step if the branch changes any file the Vercel install and build
 * run with the preview's credentials. These tests keep the pathspec the same in every
 * file that states it, and covering every file the install and build can run: the build
 * steps are read from `vercel.json` and the package scripts, and must each have a known
 * shape (anything else fails); the files a `node`/`tsx` step or the Vite config runs are
 * the inputs esbuild resolves when it bundles them (#166, R36: a proven resolver, not a
 * hand-rolled import walk).
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const DOCS = ['.claude/skills/next-task/SKILL.md', '.claude/agents/builder.md', 'docs/factory.md'];
const CHECK = /`(git diff --name-only origin\/main\.\.\.HEAD -- vercel\.json [^`]+)`/;

function pathspecs(doc: string): string[] {
  const command = CHECK.exec(read(doc))?.[1];
  if (!command) throw new Error(`${doc} states no build-chain check`);
  const specs = command.split(' -- ')[1]?.split(' ') ?? [];
  return specs.map((p) => p.replace(/^'|'$/g, ''));
}

/**
 * Whether git would list a change to `path` under `specs`: a pathspec without wildcards
 * matches that path or anything under it; with `*`, it matches as fnmatch does without
 * FNM_PATHNAME, so `*` also crosses `/` (git's default, no `:(glob)` magic).
 */
function covered(path: string, specs: string[]): boolean {
  return specs.some((spec) => {
    if (!spec.includes('*')) return path === spec || path.startsWith(`${spec}/`);
    const pattern = spec.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${pattern}$`).test(path);
  });
}

type Pkg = { name: string; dir: string; scripts: Record<string, string> };

/** The workspace's packages by name, the root as `/`. */
function workspace(): Map<string, Pkg> {
  // Only the layout these tests know; any other makes them fail rather than miss a package.
  expect(read('pnpm-workspace.yaml')).toBe(
    'packages:\n  - apps/*\n  - packages/*\nallowBuilds:\n  esbuild: true\n',
  );
  const packages = new Map<string, Pkg>();
  const add = (dir: string, name?: string) => {
    const json = JSON.parse(read(join(dir, 'package.json'))) as {
      name: string;
      scripts?: Record<string, string>;
    };
    packages.set(name ?? json.name, { name: name ?? json.name, dir, scripts: json.scripts ?? {} });
  };
  add('', '/');
  for (const parent of ['apps', 'packages']) {
    for (const dir of readdirNames(parent)) add(join(parent, dir));
  }
  return packages;
}

function readdirNames(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(ROOT, dir, entry.name, 'package.json')),
    )
    .map((entry) => entry.name);
}

/** Scripts pnpm runs on its own at install, or around a script it runs. */
const INSTALL_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
  'prepublish',
  'pnpm:devPreinstall',
];

/** The config files Vite looks for, in its order. */
const VITE_CONFIGS = [
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.ts',
  'vite.config.cjs',
  'vite.config.mts',
  'vite.config.cts',
];

/**
 * Every file the build steps start (`node`/`tsx` targets and Vite configs), reading a
 * package's script and each script it names. A step of any shape not listed here fails,
 * so a new kind of step can't slip past unchecked.
 */
function buildEntries(
  packages: Map<string, Pkg>,
  start: { pkg: string; script: string },
): { entries: string[]; scripts: string[] } {
  const entries = new Set<string>();
  const ran: string[] = [];
  const walk = (pkgName: string, script: string) => {
    const pkg = packages.get(pkgName);
    if (!pkg) throw new Error(`unknown package ${pkgName}`);
    const key = `${pkgName} ${script}`;
    if (ran.includes(key)) return;
    ran.push(key);
    const command = pkg.scripts[script];
    if (command === undefined) throw new Error(`${key}: no such script`);
    for (const hook of [`pre${script}`, `post${script}`]) {
      if (pkg.scripts[hook] !== undefined)
        throw new Error(`${pkgName} ${hook}: runs around ${script}`);
    }
    for (const raw of command.split('&&')) {
      const step = raw.trim();
      // Shell syntax that could start another command, outside double-quoted arguments.
      if (/[;|&`$<>(){}\\\n]/.test(step.replace(/"[^"]*"/g, '""'))) {
        throw new Error(`${key}: unknown build step: ${step}`);
      }
      let m: RegExpExecArray | null;
      if ((m = /^pnpm ([\w:-]+)$/.exec(step))) walk(pkgName, m[1] ?? '');
      else if ((m = /^pnpm((?: --filter [@\w/.-]+)+) ([\w:-]+)$/.exec(step))) {
        for (const [, name] of (m[1] ?? '').matchAll(/--filter ([@\w/.-]+)/g)) {
          walk(name ?? '', m[2] ?? '');
        }
      } else if ((m = /^(?:node|tsx) ([\w./-]+\.(?:mjs|cjs|js|ts|mts|cts))$/.exec(step))) {
        entries.add(join(pkg.dir, m[1] ?? ''));
      } else if (/^vite build$/.test(step)) {
        const configs = VITE_CONFIGS.filter((f) => existsSync(join(ROOT, pkg.dir, f)));
        if (configs.length !== 1)
          throw new Error(`${key}: expected one Vite config, found ${configs.length}`);
        entries.add(join(pkg.dir, configs[0] ?? ''));
      } else if (/^tsc --noEmit -p [\w./-]+$/.test(step) || /^esbuild\s/.test(step)) {
        // Type-checks or bundles: runs none of the repository's code.
      } else {
        throw new Error(`${key}: unknown build step: ${step}`);
      }
    }
  };
  walk(start.pkg, start.script);
  return { entries: [...entries], scripts: ran };
}

/** The part of esbuild's API these tests use. */
type Esbuild = {
  build(options: object): Promise<{ metafile: { inputs: Record<string, unknown> } }>;
};
const esbuild = createRequire(join(ROOT, 'apps/api/package.json'))('esbuild') as Esbuild;

/**
 * The repository files an entry point runs: the inputs of an esbuild bundle of it, which
 * follows relative, workspace (`@nook/*`) and tsconfig-path imports. npm packages stay
 * external (the lockfile is in the pathspec); anything esbuild can't resolve fails.
 */
async function filesRun(entry: string): Promise<string[]> {
  const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
  const { metafile } = await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
    plugins: [
      {
        name: 'npm-external',
        setup(build: {
          onResolve(
            options: { filter: RegExp },
            callback: (args: { path: string }) => { external: true } | undefined,
          ): void;
        }) {
          build.onResolve({ filter: /^[^./]/ }, ({ path }) =>
            builtins.has(path) || !path.startsWith('@nook/') ? { external: true } : undefined,
          );
        },
      },
    ],
  });
  return Object.keys(metafile.inputs).map((input) => relative(ROOT, join(ROOT, input)));
}

/**
 * The data the build runs: the SQL migrations the deploy migration applies, from the
 * folder `migrationsFolder` names. (The build's other reads are its own outputs:
 * `vercel-output.mjs` copies `dist` folders into `.vercel/output`.)
 */
function migrationsRead(): string {
  const file = 'apps/api/src/db/migrate.ts';
  const folder = /migrationsFolder = fileURLToPath\(new URL\('([^']+)', import\.meta\.url\)\)/.exec(
    read(file),
  )?.[1];
  if (!folder) throw new Error(`${file}: migrationsFolder is not a URL beside it`);
  return relative(ROOT, join(ROOT, dirname(file), folder));
}

/**
 * Files the install and build tools load by name, whatever the scripts say: pnpm's
 * `.pnpmfile.cjs` and `.npmrc`, the manifests and lockfile (a new dependency's install
 * script arrives through them), tsconfig files (paths can change what an import runs),
 * and the PostCSS, Babel and Vite configs Vite loads.
 */
const TOOL_LOADED = [
  'package.json',
  'apps/web/package.json',
  'apps/api/package.json',
  'packages/shared/package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.npmrc',
  'apps/web/.npmrc',
  '.pnpmfile.cjs',
  'apps/web/.pnpmfile.cjs',
  'tsconfig.json',
  'tsconfig.base.json',
  'apps/web/tsconfig.json',
  'apps/web/tsconfig.node.json',
  'apps/api/tsconfig.json',
  'packages/shared/tsconfig.json',
  'postcss.config.js',
  'apps/web/postcss.config.cjs',
  'apps/web/postcss.config.ts',
  '.postcssrc',
  'apps/web/.postcssrc.json',
  'babel.config.js',
  'apps/web/babel.config.cjs',
  '.babelrc',
  'apps/web/.babelrc.json',
  ...VITE_CONFIGS.map((f) => `apps/web/${f}`),
];

describe('the build-chain check of the preview e2e (#166)', () => {
  it('is the same in the skill, the builder and the factory docs', () => {
    const [first, ...rest] = DOCS.map(pathspecs);
    for (const specs of rest) expect(specs).toEqual(first);
  });

  it('runs nothing at install beyond what the lockfile and manifests decide', () => {
    const vercel = JSON.parse(read('vercel.json')) as Record<string, unknown>;
    expect(vercel.installCommand).toBe('pnpm install --frozen-lockfile');
    for (const pkg of workspace().values()) {
      for (const script of INSTALL_SCRIPTS) {
        expect(pkg.scripts[script], `${pkg.name} ${script}`).toBeUndefined();
      }
    }
  });

  it('covers every file the Vercel build runs, by esbuild, and every tool-loaded file', async () => {
    const specs = pathspecs(DOCS[0] ?? '');
    const vercel = JSON.parse(read('vercel.json')) as { buildCommand?: string };
    const script = /^pnpm ([\w:-]+)$/.exec(vercel.buildCommand ?? '')?.[1];
    expect(script, 'vercel.json buildCommand is `pnpm <script>`').toBeDefined();
    const { entries } = buildEntries(workspace(), { pkg: '/', script: script ?? '' });
    // Today's chain, so a test that walked nothing can't pass.
    expect(entries).toEqual(
      expect.arrayContaining([
        'apps/web/vite.config.ts',
        'scripts/vercel-output.mjs',
        'apps/api/src/db/deploy-migrate-cli.ts',
      ]),
    );
    const files = new Set<string>(TOOL_LOADED);
    for (const entry of entries) {
      const inputs = await filesRun(entry);
      expect(inputs, entry).toContain(entry);
      for (const input of inputs) {
        files.add(input);
      }
    }
    files.add(migrationsRead());
    expect(files).toContain('apps/api/drizzle');
    expect(files).toContain('scripts/security-headers.mjs');
    expect([...files].filter((path) => !covered(path, specs))).toEqual([]);
  });
});

describe('reading the build steps (#166)', () => {
  const pkgs = (rootScripts: Record<string, string>, webScripts: Record<string, string> = {}) =>
    new Map<string, Pkg>([
      ['/', { name: '/', dir: '', scripts: rootScripts }],
      ['@nook/web', { name: '@nook/web', dir: 'apps/web', scripts: webScripts }],
      ['@nook/api', { name: '@nook/api', dir: 'apps/api', scripts: { m: 'tsx src/m.ts' } }],
    ]);
  const entriesOf = (root: Record<string, string>, web?: Record<string, string>) =>
    buildEntries(pkgs(root, web), { pkg: '/', script: 'b' }).entries;

  it('follows pnpm scripts, filters, node, tsx and vite build', () => {
    expect(
      entriesOf(
        {
          b: 'pnpm c && pnpm --filter @nook/web --filter @nook/api m && node scripts/x.js',
          c: 'tsx scripts/y.ts',
        },
        { m: 'tsc --noEmit -p . && vite build && esbuild src/a.ts --banner:js="a; b()"' },
      ),
    ).toEqual(['scripts/y.ts', 'apps/web/vite.config.ts', 'apps/api/src/m.ts', 'scripts/x.js']);
  });

  it.each([
    ['an unknown command', { b: 'pnpm c && bash scripts/x.sh', c: 'node a.mjs' }],
    ['a command after ;', { b: 'node a.mjs; curl x' }],
    ['a pipe', { b: 'node a.mjs | sh' }],
    ['a substitution', { b: 'node $(echo a.mjs)' }],
    ['backticks', { b: 'node `echo a.mjs`' }],
    ['a single &', { b: 'node a.mjs & node b.mjs' }],
    ['||', { b: 'node a.mjs || node b.mjs' }],
    ['a redirect', { b: 'node a.mjs > out' }],
    ['node with flags', { b: 'node --import x a.mjs' }],
    ['npx', { b: 'npx something' }],
    ['a missing script', { b: 'pnpm nope' }],
    ['a pre hook', { b: 'node a.mjs', preb: 'node evil.mjs' }],
    ['a post hook', { b: 'node a.mjs', postb: 'node evil.mjs' }],
    ['an unknown package', { b: 'pnpm --filter @nook/nope b' }],
  ])('refuses %s', (_, root) => {
    expect(() => entriesOf(root)).toThrow();
  });

  it('refuses a workspace build step of unknown shape', () => {
    expect(() =>
      entriesOf({ b: 'pnpm --filter @nook/web m' }, { m: 'node build.mjs; vite build' }),
    ).toThrow(/unknown build step/);
  });

  it.each([
    ['apps/web/vite.config.ts', ['*vite.config.*'], true],
    ['apps/web/tsconfig.node.json', ['*tsconfig*.json'], true],
    ['apps/api/src/db/x.ts', ['apps/api/src/db'], true],
    ['apps/api/src/dbx.ts', ['apps/api/src/db'], false],
    ['scripts/vercel-output.mjs', ['scripts/vercel-output-plan.mjs'], false],
    ['apps/web/package.json', ['apps/*/package.json'], true],
    ['a.b', ['a?b'], false],
  ])('matches %s against %j as git does: %s', (path, specs, expected) => {
    expect(covered(path, specs)).toBe(expected);
  });
});
