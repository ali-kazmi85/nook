import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { E2E_DEFAULTS, e2eLocalRun, WEB_DIR, webServerCommand } from './e2e-local.mjs';

const REPO = resolve(WEB_DIR, '../..');

describe('local e2e run (E2E_WEB_PORT, E2E_API_PORT, E2E_OUT_DIR)', () => {
  it('keeps the CI defaults when nothing is set', () => {
    expect(e2eLocalRun({})).toEqual({
      webPort: 4173,
      apiPort: 8788,
      outDir: 'dist',
      resultsDir: 'test-results',
    });
  });

  it('takes its ports and build folder from the env, with results next to the build', () => {
    expect(
      e2eLocalRun({
        E2E_WEB_PORT: '20800',
        E2E_API_PORT: '20801',
        E2E_OUT_DIR: '/tmp/nook-e2e-builder-80',
      }),
    ).toEqual({
      webPort: 20800,
      apiPort: 20801,
      outDir: '/tmp/nook-e2e-builder-80',
      resultsDir: '/tmp/nook-e2e-builder-80-results',
    });
  });

  it('sets each variable on its own', () => {
    expect(e2eLocalRun({ E2E_WEB_PORT: '5000' })).toMatchObject({ webPort: 5000, apiPort: 8788 });
    expect(e2eLocalRun({ E2E_API_PORT: '5001' })).toMatchObject({ webPort: 4173, apiPort: 5001 });
    expect(e2eLocalRun({ E2E_OUT_DIR: 'dist-qa' })).toMatchObject({
      webPort: 4173,
      outDir: join(WEB_DIR, 'dist-qa'),
      resultsDir: join(WEB_DIR, 'dist-qa-results'),
    });
  });

  it.each(['', 'abc', '4173a', '80', '1023', '65536', '-1', '4173.5', ' 4173'])(
    'refuses the port %j, naming the variable',
    (value) => {
      expect(() => e2eLocalRun({ E2E_WEB_PORT: value })).toThrow(/^E2E_WEB_PORT must be a port/);
      expect(() => e2eLocalRun({ E2E_API_PORT: value })).toThrow(/^E2E_API_PORT must be a port/);
    },
  );

  it('accepts the ends of the port range', () => {
    expect(e2eLocalRun({ E2E_WEB_PORT: '1024', E2E_API_PORT: '65535' })).toMatchObject({
      webPort: 1024,
      apiPort: 65535,
    });
  });

  it('refuses the same port for the web and the API', () => {
    expect(() => e2eLocalRun({ E2E_WEB_PORT: '8788' })).toThrow(
      'E2E_WEB_PORT and E2E_API_PORT must differ (both 8788)',
    );
  });
});

describe('E2E_OUT_DIR: only a dedicated build folder, since the build empties it', () => {
  const outDir = (value: string) => e2eLocalRun({ E2E_OUT_DIR: value }).outDir;

  it.each([
    ['dist', join(WEB_DIR, 'dist')],
    ['dist/', join(WEB_DIR, 'dist')],
    ['./dist', join(WEB_DIR, 'dist')],
    ['dist-qa-80', join(WEB_DIR, 'dist-qa-80')],
    [join(WEB_DIR, 'dist-b'), join(WEB_DIR, 'dist-b')],
    ['/tmp/nook-e2e-builder-80', '/tmp/nook-e2e-builder-80'],
    ['/tmp/nook-e2e-builder-80/', '/tmp/nook-e2e-builder-80'],
    ['/tmp/x/../nook-e2e-qa-80', '/tmp/nook-e2e-qa-80'],
    [join(tmpdir(), 'nook-e2e-qa-80'), join(tmpdir(), 'nook-e2e-qa-80')],
  ])('accepts %j', (value, expected) => {
    expect(outDir(value)).toBe(expected);
  });

  it('puts the results next to the normalised folder, never inside it', () => {
    expect(e2eLocalRun({ E2E_OUT_DIR: '/tmp/nook-e2e-x/' }).resultsDir).toBe(
      '/tmp/nook-e2e-x-results',
    );
  });

  it.skipIf(!existsSync('/private/tmp'))('accepts /tmp by its real path too', () => {
    expect(outDir('/private/tmp/nook-e2e-x')).toBe('/private/tmp/nook-e2e-x');
  });

  it.each([
    '',
    '   ',
    '/',
    homedir(),
    '/tmp',
    '/tmp/',
    '/private/tmp',
    tmpdir(),
    '.',
    './',
    'src',
    'public',
    'e2e',
    'node_modules',
    '..',
    '../..',
    REPO,
    resolve(REPO, '..'),
    WEB_DIR,
    'dist/assets',
    'dist/..',
    'dist/../..',
    'distx',
    'dist-',
    'dist-.',
    'build',
    '/tmp/other',
    '/tmp/nook-e2e-',
    '/tmp/nook-e2e-a/b',
    '/tmp/nook-e2e-a/..',
    '/tmp/nook-e2e-x/../../etc',
    '/var/nook-e2e-x',
    join(homedir(), 'nook-e2e-x'),
    '/no-such-dir/nook-e2e-x',
  ])('refuses %j, naming the variable', (value) => {
    expect(() => outDir(value)).toThrow(/^E2E_OUT_DIR must be apps\/web\/dist/);
  });

  it.each([
    '/tmp/$(id)',
    '/tmp/nook-e2e-$(id)',
    '/tmp/nook-e2e-`id`',
    '/tmp/nook-e2e-$HOME',
    '/tmp/nook-e2e-${HOME}',
    "/tmp/nook-e2e-a'b",
    '/tmp/nook-e2e-a"b',
    '/tmp/nook-e2e-a;rm -rf ~',
    '/tmp/nook-e2e-a && id',
    '/tmp/nook-e2e-a|id',
    '/tmp/nook-e2e-a\nid',
    'dist-~',
    'dist-*',
  ])('refuses the shell characters in %j', (value) => {
    expect(() => outDir(value)).toThrow(/^E2E_OUT_DIR must be apps\/web\/dist/);
  });

  describe('through symlinks', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'nook-e2e-local-test-'));
    const web = join(sandbox, 'web');
    const temp = join(sandbox, 'tmp');
    const home = join(sandbox, 'home');
    for (const dir of [web, temp, home, join(temp, 'nook-e2e-real')]) mkdirSync(dir);
    writeFileSync(join(home, 'precious'), '');
    symlinkSync(home, join(temp, 'nook-e2e-link'));
    symlinkSync(join(sandbox, 'missing'), join(temp, 'nook-e2e-dangling'));
    writeFileSync(join(temp, 'nook-e2e-file'), '');
    symlinkSync(home, join(temp, 'escape'));
    symlinkSync(home, join(web, 'escape'));
    symlinkSync(home, join(web, 'dist-link'));
    symlinkSync(temp, join(sandbox, 'tmp-link'));
    const where = { webDir: web, tempDirs: [join(sandbox, 'tmp-link')] };
    const run = (value: string) => e2eLocalRun({ E2E_OUT_DIR: value }, where).outDir;

    afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

    it('refuses a folder whose checkout path has shell characters, naming them', () => {
      const odd = join(sandbox, 'we$(id)b');
      mkdirSync(odd);
      expect(() => e2eLocalRun({ E2E_OUT_DIR: 'dist-x' }, { ...where, webDir: odd })).toThrow(
        `E2E_OUT_DIR resolves to "${join(odd, 'dist-x')}", whose checkout path has characters ` +
          `the e2e command can't quote ("$()")`,
      );
      expect(e2eLocalRun({ E2E_OUT_DIR: 'dist-x' }, where).outDir).toBe(join(web, 'dist-x'));
    });

    it('names a space, ~ and + in the checkout path as the unsafe part', () => {
      const spaced = join(sandbox, 'my web~1+2');
      mkdirSync(spaced);
      expect(() => e2eLocalRun({ E2E_OUT_DIR: 'dist' }, { ...where, webDir: spaced })).toThrow(
        `whose checkout path has characters the e2e command can't quote (" ~+")`,
      );
    });

    it('accepts a temp dir reached by its real path or its link', () => {
      expect(run(join(temp, 'nook-e2e-real'))).toBe(join(temp, 'nook-e2e-real'));
      expect(run(join(sandbox, 'tmp-link', 'nook-e2e-new'))).toBe(
        join(sandbox, 'tmp-link', 'nook-e2e-new'),
      );
    });

    it.each([
      ['a symlink to another folder', 'tmp/nook-e2e-link'],
      ['a dangling symlink', 'tmp/nook-e2e-dangling'],
      ['a file', 'tmp/nook-e2e-file'],
      ['a folder under a symlinked parent', 'tmp/escape/nook-e2e-x'],
      ['a dist under a symlinked parent', 'web/escape/dist'],
      ['a dist that is a symlink', 'web/dist-link'],
    ])('refuses %s', (_, value) => {
      expect(() => run(join(sandbox, value))).toThrow(/^E2E_OUT_DIR must be/);
    });
  });
});

describe('the e2e web server command', () => {
  it('builds into the out dir and previews it on the web port, strictly', () => {
    expect(webServerCommand({ webPort: 20800, outDir: '/tmp/nook-e2e-qa-80' })).toBe(
      "pnpm build --outDir '/tmp/nook-e2e-qa-80' --emptyOutDir --bypass-lock && " +
        "pnpm preview --outDir '/tmp/nook-e2e-qa-80' --port 20800 --strictPort --bypass-lock",
    );
  });

  it('is the previous build and preview on the defaults, plus the lock bypass', () => {
    expect(webServerCommand(E2E_DEFAULTS)).toBe(
      "pnpm build --outDir 'dist' --emptyOutDir --bypass-lock && " +
        "pnpm preview --outDir 'dist' --port 4173 --strictPort --bypass-lock",
    );
  });

  it.each(['/tmp/$(id)', "/tmp/a'b", '/tmp/a b', '/tmp/`id`'])(
    'refuses to put %j in a command',
    (outDir) => {
      expect(() => webServerCommand({ webPort: 20800, outDir })).toThrow('unsafe out dir');
    },
  );
});
