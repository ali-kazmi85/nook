import { execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { at, only, startFakeGh, type Comment, type Issue, type Repo, type State } from './fakeGh';

// `next.sh --lanes N` (#163) against a fake `gh` (fakeGh.ts) that holds repos in memory,
// so claims change them and two pickers can race on one.

const nextSh = new URL('./next.sh', import.meta.url).pathname;
const CLOSED = [100, 101];

interface Lane {
  status: 'resume' | 'ready';
  number: number;
  title: string;
  criteria: boolean;
  inherited_from?: number;
}
interface Waiting {
  number: number;
  priority: string;
  reason: string;
}
interface Lanes {
  status: 'lanes';
  lanes: Lane[];
  overlapping: number[];
  lost: number[];
  /** Refills only (#276). */
  waiting?: Waiting[];
}

let gh: Awaited<ReturnType<typeof startFakeGh>>;
beforeAll(async () => {
  gh = await startFakeGh();
});
afterAll(() => gh.close());

/** A fake repo with these open issues (and #100, #101 closed); returns its id. */
const repo = (r: Repo): string => gh.repo(r, CLOSED);
const readState = (id: string): State => gh.state(id);

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * How long one next.sh run may take before it counts as hung. Each run starts dozens of
 * bash, jq and curl processes: a second or two alone, but past 30 s when two full test
 * runs share the machine and every process start waits its turn (#205).
 */
const PICK_TIMEOUT_MS = 120_000;
/**
 * The tests' own timeout: room for several next.sh runs that slow, while a hung one still
 * ends at PICK_TIMEOUT_MS and fails on its exit code, with its stderr.
 */
const PICKS = { timeout: 300_000 };

/**
 * Runs next.sh with `args` against the repo `id`. Claims are confirmed with no pause
 * (FACTORY_CLAIM_SETTLE=0) unless `env` says otherwise; an undefined value unsets it.
 */
function pick(
  id: string,
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<Run> {
  const vars: Record<string, string | undefined> = {
    PATH: `${gh.bin}:${process.env.PATH}`,
    ...gh.env(id),
    FACTORY_CLAIM_SETTLE: '0',
    ...env,
  };
  return new Promise((resolve) => {
    execFile(
      'bash',
      [nextSh, ...args],
      {
        env: Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== undefined)),
        timeout: PICK_TIMEOUT_MS,
      },
      (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    );
  });
}

async function lanes(id: string, n: number): Promise<Lanes> {
  return lanes2(id, {}, n);
}

/** Two lanes (or `n`) with these environment variables. */
async function lanes2(id: string, env: Record<string, string | undefined>, n = 2): Promise<Lanes> {
  const run = await pick(id, ['--lanes', String(n)], env);
  expect(run.code, run.stderr).toBe(0);
  return JSON.parse(run.stdout);
}

/** The lanes as `resume:<n>` and `<n>` (ready). */
const numbers = (l: Lanes) =>
  l.lanes.map((x) => (x.status === 'resume' ? `resume:${x.number}` : String(x.number)));
const claimsOn = (s: State, n: number) =>
  (s.comments[n] ?? []).filter((c) => c.body.startsWith('<!-- factory-claim:'));
const releasesOn = (s: State, n: number) =>
  (s.comments[n] ?? []).filter((c) => c.body.startsWith('<!-- factory-release:'));
const issueOf = (issues: Issue[], n: number) =>
  only(
    issues.find((i) => i.number === n),
    `issue #${n}`,
  );
const labelsOf = (s: State, n: number) => issueOf(s.issues, n).labels;
const ip = 'factory:in-progress';

// The overlap rule, as an oracle for the generated cases.
const areas = (labels: string[]) => labels.filter((l) => l.startsWith('area:'));
const alone = (labels: string[]) =>
  areas(labels).length === 0 || labels.includes('area:factory') || labels.includes('area:infra');
const overlaps = (a: Issue, b: Issue) =>
  a.number % 1200 === b.number % 1200 ||
  alone(a.labels) ||
  alone(b.labels) ||
  areas(a.labels).some((x) => b.labels.includes(x));

describe.concurrent('next.sh --lanes: arguments', PICKS, () => {
  const issues = [{ number: 3, labels: [] }];

  it.each([[[]], [['--lanes', '1']]])(
    '%j answers exactly as the single-lane picker, claiming nothing',
    async (args) => {
      const dir = repo({ issues });
      const run = await pick(dir, args);
      expect(run).toEqual({
        code: 0,
        stdout: '{"status":"ready","number":3,"title":"t3","criteria":false}\n',
        stderr: '',
      });
      expect(readState(dir).calls.filter((c) => c[1] !== 'list')).toEqual([]);
    },
  );

  it.each([
    [['--lanes']],
    [['--lanes', '0']],
    [['--lanes', '10']],
    [['--lanes', '-1']],
    [['--lanes', '2x']],
    [['--lanes', ' 2']],
    [['--lanes', '2 ']],
    [['--lanes', '']],
    [['--lanes', '$(echo 2)']],
    [['--lanes', '`echo 2`']],
    [['--lanes', '2;true']],
    [['--lanes', '２']],
    [['--lanes=2']],
    [['--lanes', '2', '--lanes', '3']],
    [['--lanes', '2', 'extra']],
    [['--lane', '2']],
    [['2']],
    [['']],
  ])('refuses %j before calling gh', async (args) => {
    const dir = repo({ issues });
    const run = await pick(dir, args);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('usage: next.sh [--lanes N]');
    expect(readState(dir).calls).toEqual([]);
  });

  it('accepts every lane count from 2 to 9', async () => {
    for (const n of [2, 5, 9]) {
      const dir = repo({
        issues: [
          { number: 3, labels: ['area:web'] },
          { number: 5, labels: ['area:api'] },
        ],
      });
      expect(numbers(await lanes(dir, n))).toEqual(['3', '5']);
    }
  });
});

describe.concurrent('next.sh --lanes: which issues run together', PICKS, () => {
  const cases: [string, number, Issue[], string[], number[]][] = [
    // name, lanes, open issues, expected lanes, expected overlapping
    [
      'disjoint areas run together',
      2,
      [
        { number: 3, labels: ['area:web'] },
        { number: 5, labels: ['area:api'] },
      ],
      ['3', '5'],
      [],
    ],
    [
      'an unlabelled issue runs alone',
      2,
      [
        { number: 3, labels: [] },
        { number: 5, labels: ['area:api'] },
      ],
      ['3'],
      [5],
    ],
    [
      'an unlabelled issue lower down waits',
      3,
      [
        { number: 3, labels: ['area:web'] },
        { number: 5, labels: [] },
        { number: 7, labels: ['area:api'] },
      ],
      ['3', '7'],
      [5],
    ],
    [
      'area:factory runs alone',
      2,
      [
        { number: 3, labels: ['area:factory'] },
        { number: 5, labels: ['area:api'] },
      ],
      ['3'],
      [5],
    ],
    [
      'area:factory with another area still runs alone',
      2,
      [
        { number: 3, labels: ['area:api'] },
        { number: 5, labels: ['area:factory', 'area:web'] },
      ],
      ['3'],
      [5],
    ],
    [
      'area:infra runs alone',
      2,
      [
        { number: 3, labels: ['area:infra'] },
        { number: 5, labels: ['area:api'] },
      ],
      ['3'],
      [5],
    ],
    [
      'area:infra lower down waits',
      3,
      [
        { number: 3, labels: ['area:web'] },
        { number: 5, labels: ['area:infra'] },
        { number: 7, labels: ['area:api'] },
      ],
      ['3', '7'],
      [5],
    ],
    [
      'area:infra with another area still runs alone',
      2,
      [
        { number: 3, labels: ['area:api'] },
        { number: 5, labels: ['area:infra', 'area:web'] },
      ],
      ['3'],
      [5],
    ],
    [
      'area:infra with another area, picked first, still runs alone',
      3,
      [
        { number: 3, labels: ['area:web', 'area:infra'] },
        { number: 5, labels: ['area:api'] },
        { number: 7, labels: ['area:qa'] },
      ],
      ['3'],
      [5, 7],
    ],
    [
      'a higher-priority area:infra issue goes first and alone',
      2,
      [
        { number: 3, labels: ['area:web'] },
        { number: 9, labels: ['area:infra', 'factory:p1'] },
      ],
      ['9'],
      [3],
    ],
    [
      'two area:infra issues never run together',
      2,
      [
        { number: 3, labels: ['area:infra'] },
        { number: 5, labels: ['area:infra'] },
      ],
      ['3'],
      [5],
    ],
    [
      'an area:infra issue that is the only ready one runs',
      2,
      [
        { number: 3, labels: ['area:infra'] },
        { number: 5, labels: ['area:api', 'factory:blocked'] },
      ],
      ['3'],
      [],
    ],
    [
      'look-alikes of area:infra are ordinary areas',
      4,
      [
        { number: 3, labels: ['area:infra-x'] },
        { number: 5, labels: ['area:INFRA'] },
        { number: 7, labels: ['area:infrastructure'] },
        { number: 9, labels: ['area:api'] },
      ],
      ['3', '5', '7', '9'],
      [],
    ],
    [
      'infra outside an area label is not area:infra',
      2,
      [
        { number: 3, labels: ['infra', 'area:web'] },
        { number: 5, labels: ['area:api', 'factory:infra'] },
      ],
      ['3', '5'],
      [],
    ],
    [
      'a shared area overlaps',
      3,
      [
        { number: 3, labels: ['area:web'] },
        { number: 5, labels: ['area:web', 'area:api'] },
        { number: 7, labels: ['area:api'] },
      ],
      ['3', '7'],
      [5],
    ],
    [
      'non-area labels never overlap',
      2,
      [
        { number: 3, labels: ['area:web', 'docs'] },
        { number: 5, labels: ['area:api', 'docs'] },
      ],
      ['3', '5'],
      [],
    ],
    [
      'numbers equal mod 1200 share a port block',
      2,
      [
        { number: 5, labels: ['area:web'] },
        { number: 1205, labels: ['area:api'] },
      ],
      ['5'],
      [1205],
    ],
    [
      'an in-progress issue resumes and holds its area',
      2,
      [
        { number: 3, labels: ['area:web', ip] },
        { number: 5, labels: ['area:web', 'factory:p1'] },
        { number: 7, labels: ['area:api'] },
      ],
      ['resume:3', '7'],
      [5],
    ],
    [
      'an unlabelled in-progress issue runs alone',
      2,
      [
        { number: 3, labels: [ip] },
        { number: 5, labels: ['area:api'] },
      ],
      ['resume:3'],
      [5],
    ],
    [
      'an area:infra in-progress issue runs alone',
      2,
      [
        { number: 3, labels: ['area:infra', ip] },
        { number: 5, labels: ['area:api'] },
      ],
      ['resume:3'],
      [5],
    ],
    [
      'an area:infra issue waits while another is in progress',
      2,
      [
        { number: 3, labels: ['area:api', ip] },
        { number: 5, labels: ['area:infra', 'factory:p1'] },
        { number: 7, labels: ['area:web'] },
      ],
      ['resume:3', '7'],
      [5],
    ],
    [
      'more in-progress issues than lanes: the lowest resume',
      2,
      [
        { number: 9, labels: ['area:web', ip] },
        { number: 4, labels: ['area:api', ip] },
        { number: 6, labels: ['area:qa', ip] },
        { number: 2, labels: ['area:perf'] },
      ],
      ['resume:4', 'resume:6'],
      [],
    ],
    [
      'an in-progress issue not resumed still holds its area',
      2,
      [
        { number: 4, labels: ['area:api', ip] },
        { number: 6, labels: ['area:qa', ip] },
        { number: 8, labels: ['area:web', ip] },
      ],
      ['resume:4', 'resume:6'],
      [],
    ],
    [
      'more lanes than ready issues',
      4,
      [
        { number: 3, labels: ['area:web'] },
        { number: 5, labels: ['area:api'] },
      ],
      ['3', '5'],
      [],
    ],
    [
      'a full set of lanes stops looking',
      2,
      [
        { number: 3, labels: ['area:web'] },
        { number: 5, labels: ['area:api'] },
        { number: 7, labels: ['area:web'] },
      ],
      ['3', '5'],
      [],
    ],
    [
      'priority first, then number',
      3,
      [
        { number: 3, labels: ['area:web', 'factory:p3'] },
        { number: 5, labels: ['area:api'] },
        { number: 7, labels: ['area:qa', 'factory:p1'] },
      ],
      ['7', '5', '3'],
      [],
    ],
    [
      'a higher priority claims a shared area first',
      2,
      [
        { number: 3, labels: ['area:web'] },
        { number: 9, labels: ['area:web', 'factory:p1'] },
        { number: 5, labels: ['area:api'] },
      ],
      ['9', '5'],
      [3],
    ],
    [
      'blocked, triage and needs-human-merge never run',
      4,
      [
        { number: 3, labels: ['area:web', 'factory:blocked'] },
        { number: 5, labels: ['area:api', 'factory:triage'] },
        { number: 7, labels: ['area:qa', 'factory:needs-human-merge'] },
        { number: 9, labels: ['area:perf'] },
      ],
      ['9'],
      [],
    ],
    [
      'an open dependency waits, a closed one runs',
      3,
      [
        { number: 3, labels: ['area:web'], body: '**Depends on:** #5' },
        { number: 5, labels: ['area:api'] },
        { number: 7, labels: ['area:qa'], body: '**Depends on:** #100' },
      ],
      ['5', '7'],
      [],
    ],
    [
      'a dependency in progress still waits',
      3,
      [
        { number: 3, labels: ['area:web'], body: '**Depends on:** #5' },
        { number: 5, labels: ['area:api', ip] },
      ],
      ['resume:5'],
      [],
    ],
  ];

  it.each(cases)('%s', async (_name, n, issues, want, overlapping) => {
    const dir = repo({ issues });
    const got = await lanes(dir, n);
    expect(numbers(got)).toEqual(want);
    expect(got.overlapping).toEqual(overlapping);
    expect(got.lost).toEqual([]);
  });

  it('reports criteria and inherited priority as next.sh does', async () => {
    const dir = repo({
      issues: [
        { number: 9, labels: ['area:web', 'factory:p1'], body: '**Depends on:** #7' },
        { number: 7, labels: ['area:api'], body: '## Acceptance criteria\n- it works' },
        { number: 4, labels: ['area:qa', ip], body: 'no list' },
      ],
    });
    expect((await lanes(dir, 3)).lanes).toEqual([
      { status: 'resume', number: 4, title: 't4', criteria: false },
      { status: 'ready', number: 7, title: 't7', criteria: true, inherited_from: 9 },
    ]);
  });

  it('breaks ties by label time in each tied group that still has free lanes, reading only those events', async () => {
    const at = (name: string, t: string) => [{ event: 'labeled', label: { name }, created_at: t }];
    const backlog: Repo = {
      issues: [
        { number: 3, labels: ['area:web', 'factory:p1'] },
        { number: 5, labels: ['area:api', 'factory:p1'] },
        { number: 7, labels: ['area:qa', 'factory:p3'] },
        { number: 8, labels: ['area:perf', 'factory:p3'] },
        { number: 2, labels: ['area:shared'] },
        { number: 6, labels: ['area:realtime'] },
      ],
      events: {
        3: at('factory:p1', '2026-12-17T12:00:00Z'),
        5: at('factory:p1', '2026-12-17T10:00:00Z'),
        7: at('factory:p3', '2026-12-17T12:00:00Z'),
        8: at('factory:p3', '2026-12-17T10:00:00Z'),
      },
    };
    const fetched = (s: State) =>
      s.calls
        .filter((c) => c[0] === 'api' && c[1]?.includes('/events'))
        .map((c) => Number(/issues\/(\d+)/.exec(c[1] ?? '')?.[1]))
        .sort();
    const all = repo(backlog);
    expect(numbers(await lanes(all, 5))).toEqual(['5', '3', '2', '6', '8']);
    expect(fetched(readState(all))).toEqual([3, 5, 7, 8]);
    const two = repo(backlog);
    expect(numbers(await lanes(two, 2))).toEqual(['5', '3']);
    expect(fetched(readState(two))).toEqual([3, 5]);
  });

  it('answers empty and blocked as next.sh does', async () => {
    expect((await pick(repo({ issues: [] }), ['--lanes', '2'])).stdout).toBe(
      '{"status":"empty"}\n',
    );
    expect(
      (await pick(repo({ issues: [{ number: 3, labels: ['factory:blocked'] }] }), ['--lanes', '2']))
        .stdout,
    ).toBe('{"status":"blocked","open":[3]}\n');
  });

  it('returns preflight first, as next.sh does', async () => {
    const tracker = [{ number: 99, body: '## Pending\n\n- [x] **R7** · process · Lanes\n' }];
    const dir = repo({ issues: [{ number: 3, labels: ['area:web', ip] }], tracker });
    expect((await pick(dir, ['--lanes', '2'])).stdout).toBe(
      '{"status":"preflight","rows":["R7"]}\n',
    );
    expect(readState(dir).calls.filter((c) => c[1] !== 'list')).toEqual([]);
  });
});

describe.concurrent('next.sh --lanes: claims', PICKS, () => {
  const two = () => [
    { number: 3, labels: ['area:web'] },
    { number: 5, labels: ['area:api'] },
  ];
  const old = (id: number, body: string): Comment => ({
    id,
    created_at: '2026-12-01T10:00:00Z',
    body,
  });
  // Made just before ours, as the fake times comments (ids from 1000 are ours).
  const recent = (id: number, body: string): Comment => ({ id, created_at: at(id), body });

  it('labels each ready lane in progress and posts one claim comment on it; resumes are left alone', async () => {
    const dir = repo({ issues: [...two(), { number: 9, labels: ['area:qa', ip] }] });
    expect(numbers(await lanes(dir, 3))).toEqual(['resume:9', '3', '5']);
    const s = readState(dir);
    for (const n of [3, 5, 9]) expect(labelsOf(s, n)).toContain(ip);
    expect(claimsOn(s, 3)).toHaveLength(1);
    expect(claimsOn(s, 3)[0]?.body).toMatch(
      /^<!-- factory-claim:[\w-]+ -->\nClaimed for lane 2 of 3 by `next.sh --lanes 3`\.$/,
    );
    expect(claimsOn(s, 5)[0]?.body).toContain('lane 3 of 3');
    expect(s.comments[9]).toBeUndefined();
    expect(releasesOn(s, 3)).toEqual([]);
  });

  it('a recent claim by another picker wins: we drop the issue, release our claim and leave its label', async () => {
    const dir = repo({
      issues: two(),
      comments: { 3: [recent(995, '<!-- factory-claim:other-1 -->\nClaimed')] },
    });
    const got = await lanes(dir, 2);
    expect(numbers(got)).toEqual(['5']);
    expect(got.lost).toEqual([3]);
    const s = readState(dir);
    expect(labelsOf(s, 3)).toContain(ip);
    expect(releasesOn(s, 3)).toHaveLength(1);
    expect(releasesOn(s, 3)[0]?.body).toContain('another picker claimed it first');
  });

  it.each([
    [
      'a claim from an earlier run (over 2 minutes before the newest)',
      [old(5, '<!-- factory-claim:old-1 -->')],
    ],
    [
      'a released claim',
      [
        recent(995, '<!-- factory-claim:other-1 -->'),
        recent(996, '<!-- factory-release:other-1 -->'),
      ],
    ],
    ['a claim marker quoted mid-comment', [recent(995, 'see <!-- factory-claim:other-1 -->')]],
    [
      'a malformed marker',
      [recent(995, '<!-- factory-claim:a b -->'), recent(996, '<!--factory-claim:x-->')],
    ],
    [
      'someone else releasing a token nobody claimed',
      [recent(995, '<!-- factory-release:nobody -->')],
    ],
  ])("doesn't stop us: %s", async (_name, comments) => {
    const dir = repo({ issues: two(), comments: { 3: comments } });
    const got = await lanes(dir, 2);
    expect(numbers(got)).toEqual(['3', '5']);
    expect(got.lost).toEqual([]);
  });

  it('a released claim of ours never counts again', async () => {
    const dir = repo({
      issues: two(),
      comments: { 3: [recent(995, '<!-- factory-claim:other-1 -->')] },
    });
    expect((await lanes(dir, 2)).lost).toEqual([3]);
    const s = readState(dir);
    // The other picker gives #3 up as well (it lost an overlap): a third picker now wins it.
    only(s.comments[3], 'comments on #3').push(
      recent(s.nextId++, '<!-- factory-release:other-1 -->'),
    );
    issueOf(s.issues, 3).labels = ['area:web'];
    expect(numbers(await lanes(dir, 2))).toEqual(['resume:5', '3']);
  });

  it.each([
    ['the label', { 'edit:3': true }, "couldn't label #3 factory:in-progress", false],
    ['the claim comment', { 'comment:3': true }, "couldn't post the claim on #3", false],
    ['reading the claims', { 'comments:3': true }, "couldn't read the claims on #3", true],
  ])(
    'a failure posting or checking %s drops that issue only',
    async (_name, fail, message, released) => {
      const dir = repo({ issues: two(), fail });
      const run = await pick(dir, ['--lanes', '2']);
      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout)).toMatchObject({ lanes: [{ number: 5 }], lost: [3] });
      expect(run.stderr).toContain(message);
      expect(releasesOn(readState(dir), 3)).toHaveLength(released ? 1 : 0);
    },
  );

  it.each([
    ['an unreadable comment URL', { badUrl: { 3: 'Created comment' } }],
    ['non-JSON claims', { rawComments: { 3: '<html>rate limited</html>' } }],
    [
      'a claim with a bad time',
      { comments: { 3: [{ id: 5, created_at: 'yesterday', body: '<!-- factory-claim:x -->' }] } },
    ],
  ])('%s drops that issue and releases our claim', async (_name, extra) => {
    const dir = repo({ issues: two(), ...extra } as Repo);
    const run = await pick(dir, ['--lanes', '2']);
    expect(JSON.parse(run.stdout)).toMatchObject({ lanes: [{ number: 5 }], lost: [3] });
    expect(releasesOn(readState(dir), 3)).toHaveLength(1);
  });

  it('an error inside the fake answers at once (a failed call), instead of hanging', async () => {
    const run = await pick(repo({ issues: two(), alsoLabel: { 3: [404] } }), ['--lanes', '2']);
    expect(JSON.parse(run.stdout)).toMatchObject({ lanes: [{ number: 5 }], lost: [3] });
    expect(run.stderr).toContain('fake gh: Error: fake gh: no issue #404');
  });

  it('gives up a pick when an overlapping issue was claimed meanwhile, and keeps the rest', async () => {
    const dir = repo({
      issues: [
        ...two(),
        { number: 8, labels: ['area:web'], body: '**Depends on:** #3' },
        { number: 11, labels: ['area:qa'], body: '**Depends on:** #3' },
      ],
      // While we claim #3, another picker claims #8 (overlapping #3) and #11 (overlapping nothing of ours).
      alsoLabel: { 3: [8, 11] },
    });
    const run = await pick(dir, ['--lanes', '2']);
    const got: Lanes = JSON.parse(run.stdout);
    expect(numbers(got)).toEqual(['5']);
    expect(got.lost).toEqual([3]);
    expect(run.stderr).toContain(
      'an issue overlapping #3 was claimed at the same time; giving #3 up',
    );
    const s = readState(dir);
    expect(labelsOf(s, 3)).not.toContain(ip);
    expect(releasesOn(s, 3)).toHaveLength(1);
    expect(labelsOf(s, 5)).toContain(ip);
    expect(releasesOn(s, 5)).toEqual([]);
  });

  it('gives up every pick when an area:infra issue was claimed meanwhile', async () => {
    const dir = repo({
      issues: [...two(), { number: 8, labels: ['area:infra'], body: '**Depends on:** #3' }],
      // While we claim #3, another picker claims #8, which overlaps everything.
      alsoLabel: { 3: [8] },
    });
    const run = await pick(dir, ['--lanes', '2']);
    const got: Lanes = JSON.parse(run.stdout);
    expect(numbers(got)).toEqual([]);
    expect(got.lost).toEqual([3, 5]);
    const s = readState(dir);
    expect(labelsOf(s, 3)).not.toContain(ip);
    expect(labelsOf(s, 5)).not.toContain(ip);
    expect(labelsOf(s, 8)).toContain(ip);
  });

  it('a claim the first read missed (a lagging replica) loses on the second read', async () => {
    const dir = repo({
      issues: two(),
      comments: { 3: [recent(995, '<!-- factory-claim:other-1 -->')] },
      hideOnce: { 3: 995 },
    });
    const run = await pick(dir, ['--lanes', '2']);
    expect(JSON.parse(run.stdout)).toMatchObject({ lanes: [{ number: 5 }], lost: [3] });
    expect(run.stderr).toContain('another picker claimed #3 first');
    expect(releasesOn(readState(dir), 3)).toHaveLength(1);
  });

  it.each([
    ['exactly 120 s before ours counts', 880, [5], [3]],
    ['121 s before ours is ignored', 879, [3, 5], []],
  ])('the window: an older claim %s', async (_name, seconds, kept, lost) => {
    const claim = { id: 500, created_at: at(seconds), body: '<!-- factory-claim:other-1 -->' };
    const got = await lanes(repo({ issues: two(), comments: { 3: [claim] } }), 2);
    expect(got.lanes.map((l) => l.number)).toEqual(kept);
    expect(got.lost).toEqual(lost);
  });

  it.each([
    ['ours alone on page 2', [], [3, 5], []],
    ['an earlier claim on page 1', [recent(990, '<!-- factory-claim:other-1 -->')], [5], [3]],
  ])('reads every page of comments: %s', async (_name, claims, kept, lost) => {
    const notes = [981, 982, 983].map((id) => recent(id, 'a note'));
    const dir = repo({ issues: two(), comments: { 3: [...claims, ...notes] }, pages: { 3: 2 } });
    const got = await lanes(dir, 2);
    expect(got.lanes.map((l) => l.number)).toEqual(kept);
    expect(got.lost).toEqual(lost);
  });

  it('waits FACTORY_CLAIM_SETTLE seconds (3 unset) between the two reads', async () => {
    for (const [settle, seconds] of [
      ['1', 1],
      [undefined, 3],
    ] as const) {
      const started = Date.now();
      const got = await lanes2(repo({ issues: two() }), { FACTORY_CLAIM_SETTLE: settle });
      expect(got.lanes.map((l) => l.number)).toEqual([3, 5]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(seconds * 1000);
    }
  });

  it.each([[''], ['x'], ['10'], ['-1'], [' 3'], ['3 '], ['1.5'], ['$(echo 1)'], ['1;true']])(
    'refuses FACTORY_CLAIM_SETTLE=%j before calling gh, for lanes only',
    async (settle) => {
      const dir = repo({ issues: two() });
      const run = await pick(dir, ['--lanes', '2'], { FACTORY_CLAIM_SETTLE: settle });
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(
        'FACTORY_CLAIM_SETTLE must be a whole number of seconds from 0 to 9',
      );
      expect(readState(dir).calls).toEqual([]);
      const single = await pick(dir, [], { FACTORY_CLAIM_SETTLE: settle });
      expect(single.stdout).toBe('{"status":"ready","number":3,"title":"t3","criteria":false}\n');
    },
  );

  it('fails loudly when it cannot re-read the in-progress issues after claiming', async () => {
    const dir = repo({ issues: two(), fail: { wip: true } });
    const run = await pick(dir, ['--lanes', '2']);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain("couldn't re-read the in-progress issues after claiming #3 5");
  });
});

// A seeded generator of backlogs, over every label combination the picker reads.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const AREAS = [
  'area:web',
  'area:api',
  'area:realtime',
  'area:factory',
  'area:infra',
  'area:infra-x',
  'area:INFRA',
];

function backlog(seed: number, { wip = true } = {}): Repo {
  const r = rng(seed);
  const chance = (p: number) => r() < p;
  const count = Math.floor(r() * 9);
  const pool = Array.from({ length: 14 }, (_, i) => i + 1);
  const picked: number[] = [];
  while (picked.length < count) {
    const n = only(pool.splice(Math.floor(r() * pool.length), 1)[0], 'number');
    picked.push(chance(0.1) ? n + 1200 : n);
  }
  const events: Repo['events'] = {};
  const issues = picked.map((number) => {
    const labels = AREAS.filter(() => chance(0.25));
    if (labels.length === 0 && chance(0.6))
      labels.push(only(AREAS[Math.floor(r() * AREAS.length)], 'area'));
    const prio = only(
      ['', 'factory:p1', 'factory:p2', 'factory:p3'][Math.floor(r() * 4)],
      'priority',
    );
    if (prio) labels.push(prio);
    if (prio && prio !== 'factory:p2' && chance(0.6)) {
      events[number] = [
        {
          event: 'labeled',
          label: { name: prio },
          created_at: `2026-12-${10 + Math.floor(r() * 9)}T10:00:00Z`,
        },
      ];
    }
    if (wip && chance(0.15)) labels.push(ip);
    if (chance(0.08)) labels.push('factory:blocked');
    if (chance(0.08)) labels.push('factory:triage');
    if (chance(0.06)) labels.push('factory:needs-human-merge');
    const deps = [...picked, ...CLOSED].filter((d) => d !== number && chance(0.12));
    const body = [
      deps.length ? `**Depends on:** ${deps.map((d) => `#${d}`).join(', ')}` : '',
      chance(0.5) ? '## Acceptance criteria\n- it works' : '',
    ].join('\n');
    return { number, labels, body };
  });
  return { issues, events };
}

/** Could this issue start now, by the picker's rules (not in progress, nothing waiting)? */
function depsOf(i: Issue): number[] {
  return [...(/^\*\*Depends on:\*\*(.*)$/m.exec(i.body ?? '')?.[1] ?? '').matchAll(/#(\d+)/g)].map(
    (m) => Number(m[1]),
  );
}

function eligible(i: Issue): boolean {
  const deps = depsOf(i);
  return (
    !i.labels.some((l) =>
      [ip, 'factory:blocked', 'factory:triage', 'factory:needs-human-merge'].includes(l),
    ) && deps.every((d) => CLOSED.includes(d))
  );
}

/** An issue's own priority: factory:p1 1, factory:p3 3, otherwise 2. */
const ownPriority = (i: Issue) =>
  i.labels.includes('factory:p1') ? 1 : i.labels.includes('factory:p3') ? 3 : 2;

/**
 * Its effective priority among the open `issues`: the highest of its own and that of every
 * open issue depending on it, directly or transitively; triage issues pass nothing down.
 */
function effective(issues: Issue[], i: Issue): number {
  const nodes = issues.filter((x) => !x.labels.includes('factory:triage'));
  const seen = new Set([i.number]);
  const queue = [i.number];
  for (let n = queue.shift(); n !== undefined; n = queue.shift())
    for (const d of nodes)
      if (!seen.has(d.number) && depsOf(d).includes(n)) {
        seen.add(d.number);
        queue.push(d.number);
      }
  return Math.min(...nodes.filter((x) => seen.has(x.number)).map(ownPriority));
}

/**
 * A generated test runs next.sh hundreds of times (the 200-seed one takes about 20 s
 * alone), alongside the other tests of its file. On a machine shared with other test runs
 * that can take many times as long (#205), so these get more than the other tests' PICKS.
 */
const GENERATED = { timeout: 600_000 };

/** Runs `check` for seeds 1..`count`, four at a time (each spawns two or three pickers). */
async function seeds(count: number, check: (seed: number) => Promise<void>): Promise<void> {
  let next = 1;
  const worker = async () => {
    while (next <= count) await check(next++);
  };
  await Promise.all(Array.from({ length: 4 }, worker));
}

describe.concurrent('next.sh --lanes over generated backlogs', PICKS, () => {
  const SEEDS = 24;

  it(`${SEEDS} seeds × 2–4 lanes: --lanes 1 is next.sh; in-progress first, no overlaps, every free lane filled, top pick as next.sh, claims only on picks`, GENERATED, async () => {
    await seeds(SEEDS, async (seed) => {
      const b = backlog(seed);
      const n = 2 + (seed % 3);
      const dir = repo(b);
      const [run, single, one] = await Promise.all([
        pick(dir, ['--lanes', String(n)]),
        pick(repo(b), []),
        pick(repo(b), ['--lanes', '1']),
      ]);
      expect(one, `seed ${seed}: --lanes 1`).toEqual(single);
      const why = `seed ${seed}, ${n} lanes: ${JSON.stringify(b.issues)} → ${run.stdout}${run.stderr}`;
      expect(run.code, why).toBe(0);
      const out = JSON.parse(run.stdout);
      const top = JSON.parse(single.stdout);
      const open = b.issues;
      const wip = open.filter((i) => i.labels.includes(ip)).sort((x, y) => x.number - y.number);
      if (open.length === 0) {
        expect(out, why).toEqual({ status: 'empty' });
        return;
      }
      if (out.status === 'blocked') {
        expect(wip, why).toEqual([]);
        expect(open.filter(eligible), why).toEqual([]);
        expect(top.status, why).toBe('blocked');
        return;
      }
      expect(out.status, why).toBe('lanes');
      const got: Lanes = out;
      const byNumber = (k: number) => issueOf(open, k);
      // In-progress issues resume first, lowest number first, at most n.
      expect(
        got.lanes.filter((l) => l.status === 'resume').map((l) => l.number),
        why,
      ).toEqual(wip.slice(0, n).map((i) => i.number));
      const ready = got.lanes.filter((l) => l.status === 'ready').map((l) => byNumber(l.number));
      expect(got.lanes.length, why).toBeLessThanOrEqual(n);
      expect(got.lost, why).toEqual([]);
      for (const p of ready) expect(eligible(p), why).toBe(true);
      // No ready lane overlaps an in-progress issue or another lane.
      const held = [...wip, ...ready];
      for (const p of ready)
        for (const h of held)
          if (h !== p) expect(overlaps(p, h), `${why}: #${p.number} vs #${h.number}`).toBe(false);
      // With a lane free, every other startable issue overlaps something held.
      if (got.lanes.length < n) {
        for (const e of open.filter(eligible))
          if (!held.includes(e))
            expect(
              held.some((h) => overlaps(e, h)),
              `${why}: #${e.number}`,
            ).toBe(true);
      }
      for (const k of got.overlapping) {
        expect(eligible(byNumber(k)), why).toBe(true);
        expect(
          held.some((h) => overlaps(byNumber(k), h)),
          why,
        ).toBe(true);
      }
      // The first lane is next.sh's own pick.
      expect({ ...got.lanes[0], status: wip.length ? 'resume' : 'ready' }, why).toEqual(top);
      // Only the ready lanes gained the label and a claim; nothing else changed.
      const s = readState(dir);
      for (const i of open) {
        const isReady = ready.includes(i);
        expect(labelsOf(s, i.number), why).toEqual(isReady ? [...i.labels, ip] : i.labels);
        expect(claimsOn(s, i.number).length, why).toBe(isReady ? 1 : 0);
        expect(releasesOn(s, i.number), why).toEqual([]);
      }
    });
  });

  it(`${SEEDS / 2} seeds: two pickers racing never hold one issue twice or overlapping issues`, GENERATED, async () => {
    let raced = 0;
    await seeds(SEEDS / 2, async (seed) => {
      const b = backlog(1000 + seed);
      // Both pickers read the backlog before either claims.
      const dir = repo({ ...b, barrier: 2 });
      const runs = await Promise.all([
        pick(dir, ['--lanes', String(2 + (seed % 2))]),
        pick(dir, ['--lanes', '2']),
      ]);
      const why = `seed ${1000 + seed}: ${JSON.stringify(b.issues)} → ${runs.map((r) => r.stdout + r.stderr).join(' | ')}`;
      for (const r of runs) expect(r.code, why).toBe(0);
      const outs = runs.map((r) => JSON.parse(r.stdout));
      if (outs[0].status !== 'lanes') {
        expect(outs[1], why).toEqual(outs[0]);
        return;
      }
      const kept = outs.flatMap((o: Lanes) =>
        o.lanes.filter((l) => l.status === 'ready').map((l) => l.number),
      );
      if (outs[0].lost.length + outs[1].lost.length > 0) raced++;
      expect(new Set(kept).size, why).toBe(kept.length);
      const wip = b.issues.filter((i) => i.labels.includes(ip));
      const held = [...wip, ...kept.map((k) => issueOf(b.issues, k))];
      for (const k of kept)
        for (const h of held)
          if (h.number !== k)
            expect(overlaps(issueOf(b.issues, k), h), `${why}: #${k} vs #${h.number}`).toBe(false);
      // An issue is in progress afterwards exactly when it was before or a picker kept it.
      const s = readState(dir);
      for (const i of b.issues)
        expect(labelsOf(s, i.number).includes(ip), `${why}: #${i.number}`).toBe(
          i.labels.includes(ip) || kept.includes(i.number),
        );
    });
    // The pickers did collide: in at least a quarter of the seeds, both claimed one issue.
    expect(raced).toBeGreaterThanOrEqual(SEEDS / 8);
  });
});

// Refills (#192): `--lanes N --holding A,B,…` picks for the lanes a run has free while its
// other lanes still hold issues A, B, …
describe.concurrent('next.sh --lanes --holding: refills', PICKS, () => {
  const refill = async (id: string, n: number, held: string): Promise<Lanes> => {
    const run = await pick(id, ['--lanes', String(n), '--holding', held]);
    expect(run.code, run.stderr).toBe(0);
    return JSON.parse(run.stdout);
  };
  const writes = (s: State) => s.calls.filter((c) => c[0] === 'issue' && c[1] !== 'list');

  it.each([
    [['--lanes', '2', '--holding']],
    [['--lanes', '2', '--holding', '']],
    [['--lanes', '2', '--holding', ',']],
    [['--lanes', '3', '--holding', '3,']],
    [['--lanes', '3', '--holding', ',3']],
    [['--lanes', '3', '--holding', '3,,5']],
    [['--lanes', '3', '--holding', '3,3']],
    [['--lanes', '4', '--holding', '3,5,3']],
    [['--lanes', '2', '--holding', 'x']],
    [['--lanes', '2', '--holding', '3x']],
    [['--lanes', '2', '--holding', '-3']],
    [['--lanes', '2', '--holding', '+3']],
    [['--lanes', '2', '--holding', '0']],
    [['--lanes', '2', '--holding', '03']],
    [['--lanes', '2', '--holding', '3.0']],
    [['--lanes', '2', '--holding', '12345678']],
    [['--lanes', '2', '--holding', ' 3']],
    [['--lanes', '2', '--holding', '3 ']],
    [['--lanes', '3', '--holding', '3, 5']],
    [['--lanes', '3', '--holding', '3 5']],
    [['--lanes', '2', '--holding', '3\n']],
    [['--lanes', '3', '--holding', '3\n5']],
    [['--lanes', '2', '--holding', '#3']],
    [['--lanes', '2', '--holding', '３']],
    [['--lanes', '2', '--holding', '$(echo 3)']],
    [['--lanes', '2', '--holding', '`echo 3`']],
    [['--lanes', '2', '--holding', '3;true']],
    [['--lanes', '2', '--holding', '*']],
    [['--lanes', '2', '--holding=3']],
    [['--lanes', '2', '--hold', '3']],
    [['--holding', '3', '--lanes', '2']],
    [['--holding', '3']],
    [['--lanes', '2', '--holding', '3', '--holding', '5']],
    [['--lanes', '2', '--holding', '3', 'extra']],
    [['--lanes', '1', '--holding', '3']],
    [['--lanes', '2', '--holding', '3,5']],
    [['--lanes', '3', '--holding', '3,5,7']],
    [['--lanes', '9', '--holding', '1,2,3,4,5,6,7,8,9']],
  ])('refuses %j before calling gh', async (args) => {
    const dir = repo({ issues: [{ number: 3, labels: ['area:web', ip] }] });
    const run = await pick(dir, args);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('usage: next.sh [--lanes N]');
    expect(run.stderr).toContain('next.sh --lanes N --holding A,B,…');
    expect(readState(dir).calls).toEqual([]);
  });

  it('accepts up to N-1 held issues, each up to seven digits', async () => {
    const big = 1234567;
    const held = [3, 5, 7, 9, 11, 13, 15, big];
    const dir = repo({
      issues: held.map((number, i) => ({ number, labels: [`area:a${i}`, ip] })),
    });
    const got = await refill(dir, 9, held.join(','));
    expect(got).toEqual({ status: 'lanes', lanes: [], overlapping: [], lost: [], waiting: [] });
  });

  it('a lane that finishes gets a new issue that overlaps no held one, while the held issue is never resumed', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 4, labels: ['area:web'] },
        { number: 5, labels: ['area:api'] },
        { number: 7, labels: ['area:qa'] },
      ],
    });
    const got = await refill(dir, 2, '3');
    expect(numbers(got)).toEqual(['5']);
    expect(got.overlapping).toEqual([4]);
    expect(got.waiting).toEqual([]);
    const s = readState(dir);
    expect(labelsOf(s, 5)).toContain(ip);
    expect(claimsOn(s, 5)[0]?.body).toMatch(
      /^<!-- factory-claim:[\w-]+ -->\nClaimed for lane 2 of 2 by `next.sh --lanes 2 --holding 3`\.$/,
    );
    // The held issue is left exactly as it was: no comment, no label change.
    expect(s.comments[3]).toBeUndefined();
    expect(writes(s).filter((c) => c[2] === '3')).toEqual([]);
  });

  it('fills every free lane: N less the held ones', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 5, labels: ['area:api'] },
        { number: 7, labels: ['area:qa'] },
        { number: 9, labels: ['area:perf'] },
      ],
    });
    const got = await refill(dir, 3, '3');
    expect(numbers(got)).toEqual(['5', '7']);
    const s = readState(dir);
    expect(claimsOn(s, 5)[0]?.body).toContain('lane 2 of 3');
    expect(claimsOn(s, 7)[0]?.body).toContain('lane 3 of 3');
    expect(labelsOf(s, 9)).not.toContain(ip);
  });

  it('a refill while a crashed lane resumes: the unheld in-progress issue resumes, the held one never', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 4, labels: ['area:api', ip] },
        { number: 5, labels: ['area:qa'] },
      ],
    });
    expect(numbers(await refill(dir, 2, '3'))).toEqual(['resume:4']);
    expect(numbers(await refill(repo({ issues: readState(dir).issues }), 3, '4'))).toEqual([
      'resume:3',
      '5',
    ]);
  });

  it('an unheld in-progress issue not resumed (no lane left) still holds its area', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 4, labels: ['area:api', ip] },
        { number: 6, labels: ['area:qa', ip] },
        { number: 5, labels: ['area:qa'] },
      ],
    });
    const got = await refill(dir, 2, '3');
    expect(numbers(got)).toEqual(['resume:4']);
    expect(writes(readState(dir))).toEqual([]);
  });

  it.each([
    ['area:factory', ['area:factory', ip]],
    ['area:factory with another area', ['area:factory', 'area:web', ip]],
    ['area:infra', ['area:infra', ip]],
    ['area:infra with another area', ['area:infra', 'area:web', ip]],
    ['no area', [ip]],
  ])('a held issue that runs alone (%s) leaves the free lane empty', async (_name, labels) => {
    const dir = repo({
      issues: [
        { number: 3, labels },
        { number: 5, labels: ['area:api'] },
        { number: 7, labels: ['area:qa'] },
      ],
    });
    expect(await refill(dir, 3, '3')).toEqual({
      status: 'lanes',
      lanes: [],
      overlapping: [5, 7],
      lost: [],
      waiting: [
        { number: 5, priority: 'p2', reason: '#3 runs alone' },
        { number: 7, priority: 'p2', reason: '#3 runs alone' },
      ],
    });
    expect(writes(readState(dir))).toEqual([]);
  });

  it('an issue that runs alone never joins a held lane', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 4, labels: ['area:factory'] },
        { number: 6, labels: [] },
        { number: 1203, labels: ['area:api'] },
        { number: 1301, labels: ['area:qa'] },
      ],
    });
    const got = await refill(dir, 2, '3');
    expect(numbers(got)).toEqual(['1301']);
    expect(got.overlapping).toEqual([4, 6, 1203]);
    expect(got.waiting).toEqual([]);
  });

  // The priority barrier (#276): a refill starts nothing of a lower priority while a
  // higher-priority ready issue waits for an open lane.
  it('a higher-priority issue that overlaps an open lane waits, and nothing of lower priority starts', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 4, labels: ['area:web', 'factory:p1'] },
        { number: 5, labels: ['area:api'] },
        { number: 7, labels: ['area:qa', 'factory:p3'] },
      ],
    });
    expect(await refill(dir, 3, '3')).toEqual({
      status: 'lanes',
      lanes: [],
      overlapping: [4],
      lost: [],
      waiting: [{ number: 4, priority: 'p1', reason: 'shares area:web with #3' }],
    });
    expect(writes(readState(dir))).toEqual([]);
  });

  it('a waiting issue inherits its dependent\'s priority', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 9, labels: ['area:api', 'factory:p1'], body: '**Depends on:** #4' },
        { number: 4, labels: ['area:factory', 'factory:p3'] },
        { number: 5, labels: ['area:qa'] },
      ],
    });
    const got = await refill(dir, 2, '3');
    expect(got.lanes).toEqual([]);
    expect(got.waiting).toEqual([{ number: 4, priority: 'p1', reason: 'runs alone' }]);
  });

  it.each([
    ['its label fails', { 'edit:4': true }],
    ['its claim comment fails', { 'comment:4': true }],
  ])(
    'a wait on a pick that is then lost (%s) is dropped from waiting; the barrier still holds',
    async (_name, fail) => {
      const dir = repo({
        issues: [
          { number: 3, labels: ['area:web', ip] },
          { number: 4, labels: ['area:api'] },
          { number: 6, labels: ['area:api'] },
          { number: 8, labels: ['area:qa'] },
          { number: 7, labels: ['area:perf', 'factory:p3'] },
        ],
        fail,
      });
      // #4 is picked and #8 fits, #6 waits on #4, the p3 is barred; then #4's claim fails.
      expect(await refill(dir, 4, '3')).toEqual({
        status: 'lanes',
        lanes: [{ status: 'ready', number: 8, title: 't8', criteria: false }],
        overlapping: [6],
        lost: [4],
        waiting: [],
      });
      expect(labelsOf(readState(dir), 7)).not.toContain(ip);
    },
  );

  it('a wait on an issue that did start stays in waiting when another pick is lost', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 4, labels: ['area:api'] },
        { number: 5, labels: ['area:web'] },
        { number: 8, labels: ['area:qa'] },
        { number: 7, labels: ['area:perf', 'factory:p3'] },
      ],
      fail: { 'edit:8': true },
    });
    expect(await refill(dir, 4, '3')).toEqual({
      status: 'lanes',
      lanes: [{ status: 'ready', number: 4, title: 't4', criteria: false }],
      overlapping: [5],
      lost: [8],
      waiting: [{ number: 5, priority: 'p2', reason: 'shares area:web with #3' }],
    });
  });

  it('a lost #42 drops only waits naming #42, never one naming #4', async () => {
    const dir = repo({
      issues: [
        { number: 4, labels: ['area:web', ip] },
        { number: 42, labels: ['area:api'] },
        { number: 44, labels: ['area:api'] },
        { number: 46, labels: ['area:web'] },
        { number: 7, labels: ['area:perf', 'factory:p3'] },
      ],
      fail: { 'edit:42': true },
    });
    expect(await refill(dir, 4, '4')).toEqual({
      status: 'lanes',
      lanes: [],
      overlapping: [44, 46],
      lost: [42],
      waiting: [{ number: 46, priority: 'p2', reason: 'shares area:web with #4' }],
    });
  });

  it('a run whose higher-priority run-alone issue waits makes no lower-priority refill, and the next run starts it', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 4, labels: ['area:factory'] },
        { number: 5, labels: ['area:api', 'factory:p3'] },
        { number: 7, labels: ['area:qa', 'factory:p3'] },
      ],
    });
    // A lane of a 3-lane run closed while #3's lane is still open: the refill waits.
    const refilled = await refill(dir, 3, '3');
    expect(refilled.lanes).toEqual([]);
    expect(refilled.waiting).toEqual([{ number: 4, priority: 'p2', reason: 'runs alone' }]);
    expect(writes(readState(dir))).toEqual([]);
    // #3's lane closes (merged): with no lane open, the run ends. The next run starts #4, alone.
    const next = repo({ issues: readState(dir).issues.filter((i) => i.number !== 3) });
    const run = await lanes(next, 3);
    expect(numbers(run)).toEqual(['4']);
    expect(run.overlapping).toEqual([5, 7]);
    expect(run).not.toHaveProperty('waiting');
    expect(labelsOf(readState(next), 4)).toContain(ip);
  });

  it('a held issue claimed by another picker is still ours: no claim, release or label change on it', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 5, labels: ['area:api'] },
      ],
      comments: {
        3: [{ id: 995, created_at: at(995), body: '<!-- factory-claim:other-1 -->\nClaimed' }],
      },
    });
    const got = await refill(dir, 2, '3');
    expect(numbers(got)).toEqual(['5']);
    const s = readState(dir);
    expect(s.comments[3]).toHaveLength(1);
    expect(labelsOf(s, 3)).toEqual(['area:web', ip]);
  });

  it.each([
    [
      'closed',
      [{ number: 5, labels: ['area:api'] }],
      '100',
      "held issue #100 isn't open (closed, or not a factory issue)",
    ],
    [
      'unknown',
      [{ number: 5, labels: ['area:api'] }],
      '42',
      "held issue #42 isn't open (closed, or not a factory issue)",
    ],
    [
      'open but not in progress',
      [
        { number: 3, labels: ['area:web'] },
        { number: 5, labels: ['area:api'] },
      ],
      '3',
      "held issue #3 isn't labelled factory:in-progress",
    ],
    [
      'blocked',
      [
        { number: 3, labels: ['area:web', 'factory:blocked'] },
        { number: 5, labels: ['area:api'] },
      ],
      '3',
      "held issue #3 isn't labelled factory:in-progress",
    ],
    [
      'one of two in progress, the other not',
      [
        { number: 3, labels: ['area:web', ip] },
        { number: 4, labels: ['area:qa'] },
        { number: 5, labels: ['area:api'] },
      ],
      '3,4',
      "held issue #4 isn't labelled factory:in-progress",
    ],
    ['the backlog empty', [], '3', "held issue #3 isn't open (closed, or not a factory issue)"],
  ])(
    'fails, claiming nothing, when a held issue is %s',
    async (_name, issues: Issue[], held, message) => {
      const dir = repo({ issues });
      const run = await pick(dir, ['--lanes', '3', '--holding', held]);
      expect(run.code).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain(`next.sh: ${message}; not refilling`);
      expect(writes(readState(dir))).toEqual([]);
    },
  );

  it('returns preflight first, as without --holding', async () => {
    const tracker = [{ number: 99, body: '## Pending\n\n- [x] **R7** · process · Lanes\n' }];
    const dir = repo({ issues: [{ number: 3, labels: ['area:web', ip] }], tracker });
    expect((await pick(dir, ['--lanes', '2', '--holding', '3'])).stdout).toBe(
      '{"status":"preflight","rows":["R7"]}\n',
    );
    expect(writes(readState(dir))).toEqual([]);
  });

  it('a lost claim on a refill is released naming the refill', async () => {
    const dir = repo({
      issues: [
        { number: 3, labels: ['area:web', ip] },
        { number: 5, labels: ['area:api'] },
      ],
      comments: {
        5: [{ id: 995, created_at: at(995), body: '<!-- factory-claim:other-1 -->' }],
      },
    });
    const got = await refill(dir, 2, '3');
    expect(got.lanes).toEqual([]);
    expect(got.lost).toEqual([5]);
    expect(releasesOn(readState(dir), 5)[0]?.body).toContain(
      'Released by `next.sh --lanes 2 --holding 3`: another picker claimed it first.',
    );
  });

  // A backlog mid-run: some lanes hold in-progress issues, others closed theirs. More areas
  // than `backlog`, and fewer issues that run alone, so refills have room to pick.
  function midRun(seed: number) {
    const r = rng(seed);
    const chance = (p: number) => r() < p;
    const areas = [...AREAS, 'area:qa', 'area:perf', 'area:docs', 'area:shared'];
    const pool = Array.from({ length: 20 }, (_, i) => i + 1);
    const picked: number[] = [];
    for (let count = 4 + Math.floor(r() * 9); picked.length < count; ) {
      const n = only(pool.splice(Math.floor(r() * pool.length), 1)[0], 'number');
      picked.push(chance(0.1) ? n + 1200 : n);
    }
    const issues: Issue[] = picked.map((number) => {
      const labels = chance(0.1)
        ? []
        : areas.filter((a) =>
            a === 'area:factory' || a === 'area:infra' ? chance(0.05) : chance(0.15),
          );
      if (labels.length === 0 && chance(0.8))
        labels.push(only(areas[Math.floor(r() * areas.length)], 'area'));
      const prio = ['', 'factory:p1', 'factory:p3'][Math.floor(r() * 3)];
      if (prio) labels.push(prio);
      if (chance(0.3)) labels.push(ip);
      if (chance(0.06)) labels.push('factory:blocked');
      if (chance(0.06)) labels.push('factory:needs-human-merge');
      const deps = [...picked, ...CLOSED].filter((d) => d !== number && chance(0.08));
      const body = deps.length ? `**Depends on:** ${deps.map((d) => `#${d}`).join(', ')}` : '';
      return { number, labels, body };
    });
    const wip = issues.filter((i) => i.labels.includes(ip));
    const held = wip.filter(() => chance(0.6)).map((i) => i.number);
    const n = Math.min(9, held.length + 1 + Math.floor(r() * 3));
    return { issues, held, n };
  }

  it(`200 seeds × 1–8 held × 2–9 lanes: a refill holds the run's other lanes, resumes only unheld issues, overlaps nothing and fills what it can above the priority barrier`, GENERATED, async () => {
    let filled = 0;
    let heldAlone = 0;
    let resumed = 0;
    let barred = 0;
    await seeds(200, async (seed) => {
      const { issues, held, n } = midRun(3000 + seed);
      if (held.length === 0) return;
      // Shuffled, so the list's order never matters.
      const list = [...held].sort((x, y) => ((x * 7 + seed) % 13) - ((y * 7 + seed) % 13));
      const dir = repo({ issues });
      const run = await pick(dir, ['--lanes', String(n), '--holding', list.join(',')]);
      const why = `seed ${3000 + seed}, ${n} lanes holding ${list}: ${JSON.stringify(issues)} → ${run.stdout}${run.stderr}`;
      expect(run.code, why).toBe(0);
      const got: Lanes = JSON.parse(run.stdout);
      expect(got.status, why).toBe('lanes');
      expect(got.lost, why).toEqual([]);
      const free = n - held.length;
      expect(got.lanes.length, why).toBeLessThanOrEqual(free);
      const wip = issues.filter((i) => i.labels.includes(ip));
      // Unheld in-progress issues resume first, lowest number first; held ones never.
      const resumes = got.lanes.filter((l) => l.status === 'resume').map((l) => l.number);
      expect(resumes, why).toEqual(
        wip
          .map((i) => i.number)
          .filter((k) => !held.includes(k))
          .sort((x, y) => x - y)
          .slice(0, free),
      );
      for (const l of got.lanes) expect(held, why).not.toContain(l.number);
      const ready = got.lanes
        .filter((l) => l.status === 'ready')
        .map((l) => issueOf(issues, l.number));
      if (ready.length) filled++;
      if (resumes.length) resumed++;
      if (held.some((h) => alone(issueOf(issues, h).labels))) heldAlone++;
      const taken = [...wip, ...ready];
      for (const p of ready) {
        expect(eligible(p), why).toBe(true);
        for (const h of taken)
          if (h !== p) expect(overlaps(p, h), `${why}: #${p.number} vs #${h.number}`).toBe(false);
      }
      // The priority barrier (#276). A lane left free means every other startable issue
      // overlaps something taken, or ranks below the issues waiting: those all share one
      // priority, are exactly the startable issues left at it, and no pick ranks below them.
      const eff = (i: Issue) => effective(issues, i);
      const waiting = got.waiting ?? [];
      expect(got.waiting, why).toBeDefined();
      if (got.lanes.length === free) expect(waiting, why).toEqual([]);
      else {
        const left = issues.filter((e) => eligible(e) && !ready.includes(e));
        const barrier = waiting.length ? eff(issueOf(issues, only(waiting[0], 'w').number)) : 4;
        for (const w of waiting) {
          expect(w.priority, why).toBe(`p${barrier}`);
          expect(w.reason, why).toMatch(/^(runs alone|#\d+ runs alone|shares (area:\S+|an e2e port block) with #\d+)$/);
        }
        for (const p of ready) expect(eff(p), why).toBeLessThanOrEqual(barrier);
        for (const e of left.filter((x) => eff(x) <= barrier))
          expect(
            taken.some((h) => overlaps(e, h)),
            `${why}: #${e.number}`,
          ).toBe(true);
        expect(
          waiting.map((w) => w.number).sort((x, y) => x - y),
          why,
        ).toEqual(
          left
            .filter((x) => eff(x) === barrier)
            .map((x) => x.number)
            .sort((x, y) => x - y),
        );
        if (left.some((x) => eff(x) > barrier && !taken.some((h) => overlaps(x, h)))) barred++;
      }
      // Only the ready picks changed: the label and one claim each; held issues untouched.
      const s = readState(dir);
      for (const i of issues) {
        const isReady = ready.includes(i);
        expect(labelsOf(s, i.number), why).toEqual(isReady ? [...i.labels, ip] : i.labels);
        expect(claimsOn(s, i.number).length, why).toBe(isReady ? 1 : 0);
        expect(releasesOn(s, i.number), why).toEqual([]);
      }
    });
    // The generator reaches refills that pick, that resume, and that hold an issue running alone.
    expect(filled).toBeGreaterThanOrEqual(20);
    expect(resumed).toBeGreaterThanOrEqual(20);
    expect(heldAlone).toBeGreaterThanOrEqual(10);
    // …and refills where the barrier held back an issue that would have fitted.
    expect(barred).toBeGreaterThanOrEqual(10);
  });

  it('20 seeds: a refill racing a whole-run picker never holds one issue twice or overlapping issues', GENERATED, async () => {
    let raced = 0;
    await seeds(20, async (seed) => {
      const { issues, held, n } = midRun(4000 + seed);
      if (held.length === 0) return;
      const dir = repo({ issues, barrier: 2 });
      const runs = await Promise.all([
        pick(dir, ['--lanes', String(n), '--holding', held.join(',')]),
        pick(dir, ['--lanes', '2']),
      ]);
      const why = `seed ${4000 + seed}: ${JSON.stringify(issues)} → ${runs.map((r) => r.stdout + r.stderr).join(' | ')}`;
      for (const r of runs) expect(r.code, why).toBe(0);
      const outs: Lanes[] = runs.map((r) => JSON.parse(r.stdout));
      const kept = outs.flatMap((o) =>
        o.lanes.filter((l) => l.status === 'ready').map((l) => l.number),
      );
      if (outs[0]?.lost.length || outs[1]?.lost.length) raced++;
      expect(new Set(kept).size, why).toBe(kept.length);
      const wip = issues.filter((i) => i.labels.includes(ip));
      const all = [...wip, ...kept.map((k) => issueOf(issues, k))];
      for (const k of kept)
        for (const h of all)
          if (h.number !== k)
            expect(overlaps(issueOf(issues, k), h), `${why}: #${k} vs #${h.number}`).toBe(false);
    });
    expect(raced).toBeGreaterThanOrEqual(2);
  });
});
