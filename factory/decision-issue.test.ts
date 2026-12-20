import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  FILE_MAX,
  LIST_LIMIT,
  TITLE_MAX,
  decisionIssue,
  findExisting,
  fold,
  parseInput,
  readDecisionFile,
} from './decision-issue.mjs';

// factory/decision-issue.mjs (#201): the coordinator's dedupe-then-file step for
// "Decision:" issues. The title and body travel as data (a file the coordinator's Write tool
// makes, then gh argv and stdin), never through a shell or inside a jq string.

type Issue = { number: number; title: string };
const body = 'Options: A, B.\nDefault shipped: A.\nFrom #201.';
const input = (title: string, b = body) => `${title}\n${b}\n`;

/** A fake gh: serves `issues` to `issue list`, files `issue create` as the next number. */
function fakeGh(issues: Issue[], fail: { list?: string; create?: string; createOut?: string } = {}) {
  const calls: { args: string[]; input?: string | undefined }[] = [];
  const gh = (args: string[], stdin?: string) => {
    calls.push({ args, input: stdin });
    if (args[1] === 'list') {
      if (fail.list !== undefined) return { status: 1, stdout: '', stderr: fail.list };
      return { status: 0, stdout: JSON.stringify(issues), stderr: '' };
    }
    if (fail.create !== undefined) return { status: 1, stdout: '', stderr: fail.create };
    const number = Math.max(0, ...issues.map((i) => i.number)) + 1;
    const title = args[args.indexOf('--title') + 1] ?? '';
    issues.push({ number, title });
    return {
      status: 0,
      stdout: fail.createOut ?? `https://github.com/o/r/issues/${number}\n`,
      stderr: '',
    };
  };
  return { gh, calls, issues };
}

// The title shapes that broke or could break a shell- or jq-quoted command.
const SHAPES: [string, string][] = [
  ['double quote', 'Decision: the "per-IP" cap'],
  ['single quote', "Decision: what's the cap"],
  ['backslash', 'Decision: path C:\\temp\\x'],
  ['double backslash', 'Decision: escape \\\\ twice'],
  ['backslash quote', 'Decision: \\" and \\\''],
  ['jq interpolation', 'Decision: \\(.title) and $t'],
  ['command substitution', 'Decision: $(touch pwned) cap'],
  ['backticks', 'Decision: `touch pwned` cap'],
  ['semicolon and pipe', 'Decision: a; rm -rf x | y && z'],
  ['variables and globs', 'Decision: $HOME ${PATH} * ? [a] ~'],
  ['history and percent', 'Decision: !! !$ %s %d'],
  ['unicode', 'Decision: café 東京 \u{1F680} \u05E9\u05DC\u05D5\u05DD'],
  ['curly quotes', 'Decision: \u201Cquoted\u201D and it\u2019s'],
  ['tab inside', 'Decision: a\tb'],
  ['looks like a flag', 'Decision: --label x --title y'],
  ['heredoc syntax inside', "Decision: END_DECISION <<'END_DECISION'"],
];

describe('parseInput', () => {
  it.each(SHAPES)('keeps a title with %s unchanged', (_, title) => {
    expect(parseInput(input(title))).toEqual({ title, body });
  });

  it('trims the title and body, and reads CRLF and a BOM', () => {
    expect(parseInput(`\uFEFF  Decision: x  \r\n\r\n${body.replace(/\n/g, '\r\n')}\r\n`)).toEqual({
      title: 'Decision: x',
      body,
    });
  });

  it.each([
    ['no prefix', 'Per-IP cap', /must start with/],
    ['lowercase prefix', 'decision: cap', /must start with/],
    ['prefix without space', 'Decision:cap', /must start with/],
    ['empty line', '', /must start with/],
    ['blank after the prefix', 'Decision:  \t  ', /must start with/],
    ['a control character', 'Decision: a\u0007b', /control/],
    ['an escape sequence', 'Decision: \u001b[31mred', /control/],
    ['a line separator', 'Decision: a\u2028b', /control/],
    ['too long', `Decision: ${'x'.repeat(TITLE_MAX)}`, /over 256/],
  ])('refuses a title with %s', (_, title, error) => {
    expect(() => parseInput(input(title))).toThrow(error);
  });

  it('accepts a title of exactly 256 characters, counting an emoji as one', () => {
    const title = `Decision: ${'\u{1F680}'.repeat(TITLE_MAX - 10)}`;
    expect(parseInput(input(title)).title).toBe(title);
  });

  it.each([
    ['no body', ''],
    ['no From line', 'Options: A, B.'],
    ['a From line not last (cut short?)', 'From #201.\nmore'],
    ['a malformed From line', 'From 201'],
    ['From #0', 'From #0.'],
  ])('refuses %s', (_, b) => {
    expect(() => parseInput(input('Decision: x', b))).toThrow(/From #<n>\./);
  });

  it('refuses a body over 65536 characters', () => {
    expect(() => parseInput(input('Decision: x', `${'y'.repeat(65536)}\nFrom #1.`))).toThrow(
      /body is over/,
    );
  });
});

describe('findExisting', () => {
  it.each(SHAPES)('finds an exact title with %s among others', (_, title) => {
    const list = [
      { number: 3, title: 'Decision: other' },
      { number: 9, title },
      { number: 12, title: `${title} (2)` },
    ];
    expect(findExisting(list, title)).toEqual({ number: 9, title });
  });

  it('prefers an exact match over a lower-numbered near match', () => {
    const list = [
      { number: 2, title: 'decision: THE cap' },
      { number: 7, title: 'Decision: the cap' },
    ];
    expect(findExisting(list, 'Decision: the cap')?.number).toBe(7);
  });

  it('takes the lowest number when several match', () => {
    const list = [
      { number: 30, title: 'Decision: x' },
      { number: 4, title: 'Decision: x' },
    ];
    expect(findExisting(list, 'Decision: x')?.number).toBe(4);
  });

  it.each([
    ['case', 'Decision: The Cap', 'decision: the cap'],
    ['whitespace runs', 'Decision:  the\tcap ', 'Decision: the cap'],
    ['curly vs straight quotes', 'Decision: it\u2019s \u201Cx\u201D', 'Decision: it\'s "x"'],
    ['dashes', 'Decision: a\u2013b\u2014c', 'Decision: a-b-c'],
    ['unicode form (NFD vs NFC)', 'Decision: cafe\u0301', 'Decision: caf\u00e9'],
    ['fullwidth letters', 'Decision: \uFF41\uFF42\uFF01', 'Decision: ab!'],
    ['zero-width characters', 'Decision: per\u200B-IP\u200D cap\uFEFF', 'Decision: per-IP cap'],
    ['a soft hyphen', 'Decision: re\u00ADconnect', 'Decision: reconnect'],
  ])('treats a title differing only in %s as the same issue', (_, stored, ours) => {
    expect(fold(stored)).toBe(fold(ours));
    expect(findExisting([{ number: 5, title: stored }], ours)?.number).toBe(5);
  });

  it.each([
    ['a different word', 'Decision: the cap'],
    ['a suffix', 'Decision: per-IP cap v2'],
    ['no prefix', 'per-IP cap'],
  ])('does not match %s', (_, stored) => {
    expect(findExisting([{ number: 5, title: stored }], 'Decision: per-IP cap')).toBeUndefined();
  });

  // Compatibility forms (NFKC) would fold these together, and merge distinct decisions.
  it.each([
    ['a superscript', 'Decision: cap of 10\u00B2', 'Decision: cap of 102'],
    ['a vulgar fraction', 'Decision: \u00BD the limit', 'Decision: 12 the limit'],
    ['a ligature', 'Decision: \uFB01le cap', 'Decision: file cap'],
    ['a circled digit', 'Decision: step \u2460', 'Decision: step 1'],
    ['a backtick vs a quote', 'Decision: the `cap` flag', "Decision: the 'cap' flag"],
  ])('keeps a title with %s distinct', (_, stored, ours) => {
    expect(fold(stored)).not.toBe(fold(ours));
    expect(findExisting([{ number: 5, title: stored }], ours)).toBeUndefined();
  });

  it.each([
    ['an object', { number: 1, title: 'x' }],
    ['null', null],
    ['an entry without a title', [{ number: 1 }]],
    ['a string number', [{ number: '1', title: 'x' }]],
    ['a null entry', [null]],
  ])('refuses a list that is %s', (_, list) => {
    expect(() => findExisting(list, 'Decision: x')).toThrow(/JSON array|without a number/);
  });

  it(`refuses a list of ${LIST_LIMIT} issues, which may be truncated`, () => {
    const list = Array.from({ length: LIST_LIMIT }, (_, i) => ({ number: i + 1, title: `t${i}` }));
    expect(() => findExisting(list, 'Decision: x')).toThrow(/truncated/);
    expect(findExisting(list.slice(1), 'Decision: x')).toBeUndefined();
  });

  // Seeded generator: random titles over an alphabet of every quoting hazard, each found
  // exactly when present, and never confused with a title one character different.
  it('finds 300 generated titles exactly, and not their one-character variants', () => {
    const alphabet = [...'aZ09 "\'\\`$(){};|&<>*?!#%~\t-', 'é', '東', '\u{1F680}', '\u2019', '\u201C'];
    let seed = 201;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 300; i++) {
      const length = 1 + rand(40);
      const words = Array.from({ length }, () => alphabet[rand(alphabet.length)]).join('');
      const title = `Decision: x${words}x`;
      const variant = `Decision: x${words}xQ`;
      expect(findExisting([{ number: 1, title: variant }], title)).toBeUndefined();
      expect(findExisting([{ number: 1, title: variant }, { number: 2, title }], title)).toEqual({
        number: 2,
        title,
      });
    }
  });
});

describe('decisionIssue', () => {
  it('files a new issue with the labels, the title as one argument and the body on stdin', () => {
    const f = fakeGh([{ number: 1, title: 'Decision: other' }]);
    const title = SHAPES[0]?.[1] ?? '';
    expect(decisionIssue({ input: input(title), area: 'web', gh: f.gh })).toEqual({
      action: 'filed',
      number: 2,
      title,
    });
    expect(f.calls[0]?.args).toEqual([
      'issue', 'list', '--state', 'all', '--limit', String(LIST_LIMIT), '--json', 'number,title',
    ]);
    expect(f.calls[1]).toEqual({
      args: [
        'issue', 'create', '--label', 'factory,factory:triage,area:web',
        '--title', title, '--body-file', '-',
      ],
      input: body,
    });
  });

  it('leaves out the area label without --area', () => {
    const f = fakeGh([]);
    decisionIssue({ input: input('Decision: x'), gh: f.gh });
    expect(f.calls[1]?.args[3]).toBe('factory,factory:triage');
  });

  it('a second run with the same title finds the issue the first filed (no duplicate)', () => {
    const f = fakeGh([]);
    const first = decisionIssue({ input: input("Decision: it's \"x\""), gh: f.gh });
    const second = decisionIssue({ input: input("Decision: it's \"x\""), gh: f.gh });
    expect(first).toMatchObject({ action: 'filed', number: 1 });
    expect(second).toEqual({ action: 'existing', number: 1, title: "Decision: it's \"x\"" });
    expect(f.calls.filter((c) => c.args[1] === 'create')).toHaveLength(1);
  });

  it('uses a near match, and names its title', () => {
    const f = fakeGh([{ number: 8, title: 'Decision: it\u2019s the cap' }]);
    expect(decisionIssue({ input: input("Decision: it's the cap"), gh: f.gh })).toEqual({
      action: 'existing',
      number: 8,
      title: "Decision: it's the cap",
      matched: 'Decision: it\u2019s the cap',
    });
    expect(f.calls).toHaveLength(1);
  });

  it.each([
    ['gh issue list fails', { list: 'HTTP 502' }, /gh issue list failed: HTTP 502/],
    ['gh issue create fails', { create: 'label not found' }, /gh issue create failed/],
    ['gh issue create prints no URL', { createOut: 'ok\n' }, /no issue URL/],
  ])('stops when %s', (_, fail, error) => {
    const f = fakeGh([], fail);
    expect(() => decisionIssue({ input: input('Decision: x'), gh: f.gh })).toThrow(error);
  });

  it.each([
    ['not JSON', 'failed to parse jq expression'],
    ['empty', ''],
    ['an object', '{"number":1}'],
  ])('stops, without filing, when the list output is %s', (_, stdout) => {
    const calls: string[][] = [];
    const gh = (args: string[]) => {
      calls.push(args);
      return { status: 0, stdout, stderr: '' };
    };
    expect(() => decisionIssue({ input: input('Decision: x'), gh })).toThrow(/JSON/);
    expect(calls).toHaveLength(1);
  });

  it.each(['', 'Web', 'area:web', 'a b', 'web;x', '../x', '-x'])(
    'refuses --area %j before calling gh',
    (area) => {
      const f = fakeGh([]);
      expect(() => decisionIssue({ input: input('Decision: x'), area, gh: f.gh })).toThrow(/--area/);
      expect(f.calls).toHaveLength(0);
    },
  );

  it('refuses a bad title before calling gh', () => {
    const f = fakeGh([]);
    expect(() => decisionIssue({ input: input('cap'), gh: f.gh })).toThrow(/must start/);
    expect(f.calls).toHaveLength(0);
  });
});

// The command as SKILL.md writes it: the coordinator's Write tool makes the file (here,
// writeFileSync: no shell), then a one-line `node … --file <path>` in bash, with a gh shim
// on PATH that records its arguments and stdin, and serves a list from a file.
describe('the CLI with a decision file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nook-decision-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(import.meta.dirname, 'decision-issue.mjs');
  const decision = join(dir, 'decision-201-1.md');
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/bash
if [[ "$2" == list ]]; then
  [[ -n "$GH_LIST_FAIL" ]] && { echo "$GH_LIST_FAIL" >&2; exit 1; }
  cat "$GH_DIR/list.json"; exit 0
fi
printf '%s\\0' "$@" > "$GH_DIR/create.args"
cat > "$GH_DIR/create.body"
echo "https://github.com/o/r/issues/42"
`,
    { mode: 0o755 },
  );
  const env = (extra: Record<string, string> = {}) => ({
    ...process.env,
    ...extra,
    PATH: `${dir}:${process.env.PATH}`,
    GH_DIR: dir,
  });

  /** Writes the decision file, then runs the one-line command through bash from `dir`. */
  const run = (text: string, list: Issue[], args = `--file ${decision}`, extra = {}) => {
    writeFileSync(decision, text);
    writeFileSync(join(dir, 'list.json'), JSON.stringify(list));
    for (const f of ['create.args', 'create.body', 'pwned']) rmSync(join(dir, f), { force: true });
    return spawnSync('bash', ['-c', `cd "$GH_DIR" && node ${script} ${args}`], {
      encoding: 'utf8',
      env: env(extra),
    });
  };
  const created = () => {
    try {
      return readFileSync(join(dir, 'create.args'), 'utf8').split('\0').slice(0, -1);
    } catch {
      return undefined;
    }
  };
  const pwned = () => {
    try {
      readFileSync(join(dir, 'pwned'));
      return true;
    } catch {
      return false;
    }
  };

  it.each(SHAPES)('files a title with %s byte for byte, and runs nothing in it', (_, title) => {
    const r = run(input(title), [{ number: 1, title: 'Decision: other' }], `--area factory --file ${decision}`);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ action: 'filed', number: 42, title });
    expect(created()).toEqual([
      'issue', 'create', '--label', 'factory,factory:triage,area:factory',
      '--title', title, '--body-file', '-',
    ]);
    expect(readFileSync(join(dir, 'create.body'), 'utf8')).toBe(body);
    expect(pwned()).toBe(false);
  });

  it('files a body holding heredoc markers, backticks and $(…) lines byte for byte, running none', () => {
    const hostile = [
      'Options:',
      'END_DECISION',
      "EOF",
      'Default: run `touch pwned` later',
      '$(touch pwned)',
      "'; touch pwned; '",
      '"$(touch pwned)"',
      '```sh',
      'rm -rf / && pnpm db:migrate',
      '```',
      'Path: C:\\temp\\x and \\\\ and $HOME',
      'From #201.',
    ].join('\n');
    const r = run(`Decision: x\n${hostile}\n`, []);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, 'create.body'), 'utf8')).toBe(hostile);
    expect(pwned()).toBe(false);
  });

  it.each(SHAPES)('finds an existing title with %s and files nothing', (_, title) => {
    const r = run(input(title), [{ number: 17, title }]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ action: 'existing', number: 17, title });
    expect(created()).toBeUndefined();
  });

  it('exits 2 without filing when gh issue list fails', () => {
    const r = run(input('Decision: x'), [], undefined, { GH_LIST_FAIL: 'HTTP 502' });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/decision-issue: gh issue list failed: HTTP 502/);
    expect(created()).toBeUndefined();
  });

  it('exits 2 without filing on an unfinished body', () => {
    const r = run('Decision: x\nOptions: A, B.\n', []);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/decision-issue: the body must end with a "From #<n>\." line/);
    expect(created()).toBeUndefined();
  });

  it.each([
    ['nothing', ''],
    ['no --file', '--area web'],
    ['--file without a value', '--file'],
    ['--file twice', `--file ${decision} --file ${decision}`],
    ['--area twice', `--area a --area b --file ${decision}`],
    ['an unknown flag', `--title x --file ${decision}`],
    ['a stray argument', `--file ${decision} web`],
  ])('exits 2 on the usage error: %s', (_, args) => {
    const r = run(input('Decision: x'), [], args);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/usage/);
    expect(created()).toBeUndefined();
  });

  it('takes --area and --file in either order, from any folder', () => {
    writeFileSync(decision, input('Decision: x'));
    writeFileSync(join(dir, 'list.json'), '[]');
    const out = execFileSync(process.execPath, [script, '--file', decision, '--area', 'web'], {
      cwd: '/',
      encoding: 'utf8',
      env: env(),
    });
    expect(JSON.parse(out)).toMatchObject({ action: 'filed', title: 'Decision: x' });
    expect(created()?.[3]).toBe('factory,factory:triage,area:web');
  });
});

describe('readDecisionFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nook-decision-file-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'decision.md');
  writeFileSync(file, input('Decision: x'));

  it('reads a regular file at a plain absolute path', () => {
    expect(readDecisionFile(file)).toBe(input('Decision: x'));
  });

  it.each([
    ['blank', ''],
    ['relative', 'decision.md'],
    ['dot-relative', './decision.md'],
    ['home', '~/decision.md'],
    ['.. traversal', `${dir}/../x/decision.md`],
    ['a space', `${dir}/my decision.md`],
    ['command substitution', `${dir}/$(touch x).md`],
    ['backticks', `${dir}/\`x\`.md`],
    ['a semicolon', `${dir}/a;b.md`],
    ['quotes', `${dir}/"a'.md`],
    ['a glob', `${dir}/*.md`],
    ['a newline', `${dir}/a\nb.md`],
    ['non-ASCII', `${dir}/d\u00e9cision.md`],
    ['too long', `/${'a'.repeat(1024)}`],
  ])('refuses a path that is %s', (_, path) => {
    expect(() => readDecisionFile(path)).toThrow(/plain absolute path/);
  });

  it('refuses a missing file', () => {
    expect(() => readDecisionFile(join(dir, 'missing.md'))).toThrow(/can't open --file .*ENOENT/);
  });

  it('refuses a directory', () => {
    expect(() => readDecisionFile(dir)).toThrow(/not a regular file/);
  });

  it('refuses a symlink, even to a good file', () => {
    const link = join(dir, 'link.md');
    symlinkSync(file, link);
    expect(() => readDecisionFile(link)).toThrow(/is a symlink/);
  });

  it(`reads ${FILE_MAX} bytes and refuses one more`, () => {
    const big = join(dir, 'big.md');
    writeFileSync(big, 'x'.repeat(FILE_MAX));
    expect(readDecisionFile(big)).toHaveLength(FILE_MAX);
    writeFileSync(big, 'x'.repeat(FILE_MAX + 1));
    expect(() => readDecisionFile(big)).toThrow(/over \d+ bytes/);
  });

  it('refuses a file that is not UTF-8', () => {
    const bad = join(dir, 'bad.md');
    writeFileSync(bad, Buffer.from([0x44, 0xff, 0xfe, 0x0a]));
    expect(() => readDecisionFile(bad)).toThrow(/not UTF-8/);
  });
});
