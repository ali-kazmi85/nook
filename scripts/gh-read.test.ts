import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ghArgs } from './gh-read.mjs';

// The read-only gh wrapper (#165) is the lock between agents and a token that can write:
// every refusal is a row here, and a fake `gh` on PATH proves what reaches gh, and that a
// refused call never starts it.

const script = new URL('./gh-read.mjs', import.meta.url).pathname;
const P = 'repos/{owner}/{repo}';

/** Argument lists the wrapper must refuse, with what each one tries. */
const REFUSED: [string, string[]][] = [
  ['nothing', []],
  ['an empty path', ['']],
  ['two paths', [`${P}/a`, `${P}/b`]],
  ['-X', [P, '-X', 'POST']],
  ['-X GET (any method flag)', [P, '-X', 'GET']],
  ['--method', [P, '--method', 'POST']],
  ['--method=GET', [P, '--method=GET']],
  ['-XPOST', [P, '-XPOST']],
  ['-f', [P, '-f', 'body=x']],
  ['-fx', [P, '-fx']],
  ['-F', [P, '-F', 'n=1']],
  ['--field', [P, '--field', 'a=b']],
  ['--field=', [P, '--field=a=b']],
  ['--raw-field', [P, '--raw-field', 'a=b']],
  ['--input', [P, '--input', 'body.json']],
  ['--input -', [P, '--input', '-']],
  ['-H', [P, '-H', 'X-HTTP-Method-Override: DELETE']],
  ['--header', [P, '--header', 'Accept: x']],
  ['--hostname', [P, '--hostname', 'evil.example']],
  ['--hostname=', [P, '--hostname=evil.example']],
  ['--cache', [P, '--cache', '1h']],
  ['-p preview', [P, '-p', 'x']],
  ['-t template', [P, '-t', '{{.}}']],
  ['--verbose', [P, '--verbose']],
  ['-i', [P, '-i']],
  ['--silent', [P, '--silent']],
  ['--slurp', [P, '--paginate', '--slurp']],
  ['an unknown flag', [P, '--frobnicate']],
  ['--help', [P, '--help']],
  ['--paginate=true', [P, '--paginate=true']],
  ['repeated --paginate', [P, '--paginate', '--paginate']],
  ['--jq with no value', [P, '--jq']],
  ['--jq with an empty value', [P, '--jq', '']],
  ['-q with no value', [P, '-q']],
  ['--jq=expr (one argument)', [P, '--jq=.x']],
  ['repeated --jq', [P, '--jq', '.a', '--jq', '.b']],
  ['--jq then -q', [P, '--jq', '.a', '-q', '.b']],
  ['--', ['--', P]],
  ['-- after the path', [P, '--']],
  ['a lone -', [P, '-']],
  ['a flag before the path', ['-f', 'a=b', P]],
  ['graphql', ['graphql']],
  ['graphql with a query', ['graphql', '-f', 'query={viewer{login}}']],
  ['an https URL', ['https://api.github.com/repos/a/b']],
  ['an http URL', ['http://evil.example/repos/{owner}/{repo}']],
  ['a protocol-relative URL', ['//evil.example/repos/{owner}/{repo}']],
  ['an absolute path', [`/${P}/issues`]],
  ['another repository', ['repos/octo/hello/issues']],
  ['a user endpoint', ['user']],
  ['a prefix look-alike', [`${P}x/issues`]],
  ['the prefix without its slash', [`${P}issues`]],
  ['.. traversal', [`${P}/../../users/x`]],
  ['a . segment', [`${P}/./issues`]],
  ['an empty segment', [`${P}//issues`]],
  ['a trailing slash', [`${P}/`]],
  ['a space', [`${P}/issues 1`]],
  ['a tab', [`${P}/issues\t1`]],
  ['a newline', [`${P}/issues\n-X`]],
  ['a control character', [`${P}/issues\u0007`]],
  ['a NUL-free DEL', [`${P}/issues\u007f`]],
  ['leading whitespace', [` ${P}`]],
  ['unicode in the path', [`${P}/issués`]],
  ['unicode in the query', [`${P}/issues?q=é`]],
  ['a fullwidth slash', [`${P}／issues`]],
  ['a percent-encoded slash', [`${P}/a%2F..%2Fb`]],
  ['a {branch} placeholder', [`${P}/branches/{branch}`]],
  ['a placeholder-looking owner', ['repos/{owner}/{other}/issues']],
  ['a fragment', [`${P}/issues#x`]],
  ['shell metacharacters', [`${P}/issues;gh api -X POST x`]],
  ['$(…)', [`${P}/$(id)`]],
  ['backticks', [`${P}/\`id\``]],
  ['quotes', [`${P}/"x"`]],
  ['a space in the query', [`${P}/issues?q=a b`]],
  ['a slash in the query', [`${P}/issues?x=/`]],
  ['a backslash', [`${P}\\issues`]],
];

/** Argument lists it accepts, and exactly what gh then gets. */
const ACCEPTED: [string[], string[]][] = [
  [[P], ['api', '--method', 'GET', P]],
  [[`${P}/deployments`], ['api', '--method', 'GET', `${P}/deployments`]],
  [
    [`${P}/commits/abc123/statuses?per_page=100`],
    ['api', '--method', 'GET', `${P}/commits/abc123/statuses?per_page=100`],
  ],
  [[`${P}/actions/runs?a=1&b=2`], ['api', '--method', 'GET', `${P}/actions/runs?a=1&b=2`]],
  [
    [`${P}/search?q=repo:x+is:open%20y`],
    ['api', '--method', 'GET', `${P}/search?q=repo:x+is:open%20y`],
  ],
  [
    [`${P}/x`, '--jq', '.[].context'],
    ['api', '--method', 'GET', `${P}/x`, '--jq=.[].context'],
  ],
  [
    [`${P}/x`, '-q', '.a'],
    ['api', '--method', 'GET', `${P}/x`, '--jq=.a'],
  ],
  [
    [`${P}/x`, '--paginate'],
    ['api', '--method', 'GET', `${P}/x`, '--paginate'],
  ],
  [
    ['--paginate', '--jq', 'length', `${P}/x`],
    ['api', '--method', 'GET', `${P}/x`, '--jq=length', '--paginate'],
  ],
  // A jq expression that looks like a flag stays the value of --jq.
  [
    [`${P}/x`, '--jq', '-f'],
    ['api', '--method', 'GET', `${P}/x`, '--jq=-f'],
  ],
  [
    [`${P}/x`, '--jq', '--method=POST'],
    ['api', '--method', 'GET', `${P}/x`, '--jq=--method=POST'],
  ],
  [
    [`${P}/x`, '--jq', '.a | select(.b == "c d")\n'],
    ['api', '--method', 'GET', `${P}/x`, '--jq=.a | select(.b == "c d")\n'],
  ],
];

describe('ghArgs', () => {
  it.each(REFUSED)('refuses %s', (_what, argv) => {
    expect(ghArgs(argv)).toMatchObject({ ok: false });
  });

  it.each(ACCEPTED)('accepts %j', (argv, args) => {
    expect(ghArgs(argv)).toEqual({ ok: true, args });
  });

  // Seeded property test: any argument list built from allowed and refused pieces, in any
  // order, is either refused or reaches gh as GET with only the allowed flags after the path.
  it('never lets a write trigger through, over 2000 random argument lists', () => {
    const pieces = [
      P,
      `${P}/issues`,
      `${P}/a?b=1&c=2`,
      'graphql',
      'https://x/y',
      `${P}/../z`,
      '',
      '--jq',
      '-q',
      '.a',
      '-f',
      'x=1',
      '-F',
      '--field',
      '--raw-field',
      '--input',
      '-',
      '-X',
      'POST',
      '--method',
      '--method=POST',
      '-H',
      'X: y',
      '--hostname',
      '--paginate',
      '--paginate=1',
      '--',
      '-fx',
      '--cache',
      'é',
    ];
    const writeFlag = /^(-X|--method|-f|-F|--field|--raw-field|--input|-H|--header|--hostname)/;
    let seed = 165;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    let accepted = 0;
    for (let run = 0; run < 2000; run++) {
      const argv = Array.from({ length: 1 + rand(5) }, () => pieces[rand(pieces.length)] as string);
      const parsed = ghArgs(argv);
      if (!parsed.ok) continue;
      accepted++;
      const [api, method, get, path, ...flags] = parsed.args;
      expect([api, method, get]).toEqual(['api', '--method', 'GET']);
      expect(path?.startsWith(P)).toBe(true);
      for (const flag of flags) {
        expect(flag === '--paginate' || flag.startsWith('--jq=')).toBe(true);
        expect(writeFlag.test(flag)).toBe(false);
      }
    }
    expect(accepted).toBeGreaterThan(0);
  });
});

describe('gh-read.mjs with a fake gh', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'gh-read-'));
    writeFileSync(
      join(dir, 'gh'),
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        'fs.writeFileSync(process.env.FAKE_GH_LOG, JSON.stringify(process.argv.slice(2)));',
        "process.stdout.write('fake out');",
        "process.stderr.write('fake err');",
        'process.exit(Number(process.env.FAKE_GH_EXIT));',
      ].join('\n'),
    );
    chmodSync(join(dir, 'gh'), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** How the script is started: its path, the cwd, node's own flags, and NODE_OPTIONS. */
  interface Entry {
    entry?: string;
    cwd?: string;
    node?: string[];
    nodeOptions?: string;
  }
  let calls = 0;
  function run(
    argv: string[],
    exit = 0,
    { entry = script, cwd, node = [], nodeOptions }: Entry = {},
  ) {
    const log = join(dir, `call-${calls++}.json`);
    return new Promise<{
      code: number;
      stdout: string;
      stderr: string;
      ghArgs: string[] | undefined;
    }>((resolve) => {
      execFile(
        process.execPath,
        [...node, entry, ...argv],
        {
          cwd,
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            FAKE_GH_LOG: log,
            FAKE_GH_EXIT: String(exit),
            ...(nodeOptions === undefined ? {} : { NODE_OPTIONS: nodeOptions }),
          },
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number(error.code ?? 1) : 0,
            stdout,
            stderr,
            ghArgs: existsSync(log)
              ? (JSON.parse(readFileSync(log, 'utf8')) as string[])
              : undefined,
          }),
      );
    });
  }

  it('passes exactly the accepted arguments to gh, and its output and exit code back', async () => {
    for (const [argv, args] of ACCEPTED) {
      const r = await run(argv, 3);
      expect(r.ghArgs).toEqual(args);
      expect(r).toMatchObject({ code: 3, stdout: 'fake out', stderr: 'fake err' });
    }
    expect((await run([P], 0)).code).toBe(0);
  }, 60_000);

  it('never starts gh for a refused call, and exits 2 with the usage', async () => {
    const results = await Promise.all(
      REFUSED.map(async ([what, argv]) => ({ what, r: await run(argv) })),
    );
    for (const { what, r } of results) {
      expect(r.ghArgs, what).toBeUndefined();
      expect(r.code, what).toBe(2);
      expect(r.stderr, what).toContain('usage: node scripts/gh-read.mjs');
      expect(r.stdout, what).toBe('');
    }
  }, 60_000);

  // Every way of starting the script must reach main: a skipped main exits 0 with no output,
  // which an agent could read as an empty answer. macOS's tmpdir is itself behind a symlink.
  it('runs main from a symlinked directory or file, with or without preserved symlinks, and from relative paths', async () => {
    const scripts = dirname(script);
    symlinkSync(scripts, join(dir, 'linked-scripts'));
    symlinkSync(script, join(dir, 'linked-gh-read.mjs'));
    const linkedDir = join(dir, 'linked-scripts', 'gh-read.mjs');
    const linkedFile = join(dir, 'linked-gh-read.mjs');
    const keep = '--preserve-symlinks-main';
    const entries: [string, Entry][] = [
      ['a symlinked directory', { entry: linkedDir }],
      ['a symlinked file', { entry: linkedFile }],
      // These keep the link path in import.meta.url (#165 review), so the guard resolves both sides.
      [`a symlinked directory with ${keep}`, { entry: linkedDir, node: [keep] }],
      [`a symlinked file with ${keep}`, { entry: linkedFile, node: [keep] }],
      [`a symlinked directory with NODE_OPTIONS=${keep}`, { entry: linkedDir, nodeOptions: keep }],
      [`a symlinked file with NODE_OPTIONS=${keep}`, { entry: linkedFile, nodeOptions: keep }],
      [
        `a symlinked directory with --preserve-symlinks ${keep}`,
        { entry: linkedDir, node: ['--preserve-symlinks', keep] },
      ],
      [
        `a symlinked file with --preserve-symlinks ${keep}`,
        { entry: linkedFile, node: ['--preserve-symlinks', keep] },
      ],
      ['a relative path from scripts/', { entry: './gh-read.mjs', cwd: scripts }],
      [
        'a relative path from the repo root',
        { entry: 'scripts/gh-read.mjs', cwd: dirname(scripts) },
      ],
      ['a relative path through the symlink', { entry: 'linked-scripts/gh-read.mjs', cwd: dir }],
      ['a relative symlinked file', { entry: './linked-gh-read.mjs', cwd: dir }],
    ];
    for (const [what, how] of entries) {
      const refused = await run([P, '-X', 'POST'], 0, how);
      expect(refused.ghArgs, what).toBeUndefined();
      expect(refused.code, what).toBe(2);
      expect(refused.stderr, what).toContain('usage: node scripts/gh-read.mjs');
      const accepted = await run([`${P}/deployments`, '-q', 'length'], 4, how);
      expect(accepted.ghArgs, what).toEqual([
        'api',
        '--method',
        'GET',
        `${P}/deployments`,
        '--jq=length',
      ]);
      expect(accepted, what).toMatchObject({ code: 4, stdout: 'fake out', stderr: 'fake err' });
    }
  }, 60_000);
});
