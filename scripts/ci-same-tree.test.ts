import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decide } from './ci-same-tree.mjs';

const REPO = 'owner/nook';
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const OTHER_TREE = 'd'.repeat(40);
const RUN_URL = 'https://github.com/owner/nook/actions/runs/77';
const PULLS_PATH = `repos/${REPO}/commits/${SHA}/pulls`;
const RUNS_PATH = `repos/${REPO}/actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=${HEAD}&per_page=100`;

type Json = Record<string, unknown>;

const pull = (over: Json = {}): Json => ({
  number: 296,
  html_url: 'https://github.com/owner/nook/pull/296',
  merged_at: '2026-12-20T04:11:37Z',
  merge_commit_sha: SHA,
  base: { ref: 'main', repo: { full_name: REPO } },
  head: { sha: HEAD },
  ...over,
});

const ciRun = (over: Json = {}): Json => ({
  id: 77,
  html_url: RUN_URL,
  event: 'pull_request',
  status: 'completed',
  conclusion: 'success',
  head_sha: HEAD,
  path: '.github/workflows/ci.yml',
  created_at: '2026-12-20T03:52:24Z',
  ...over,
});

interface World {
  tree?: string | Error;
  pulls?: unknown;
  runs?: unknown;
  records?: Record<number, string | Error>;
}

/** Deps answering from `world`; an Error rejects, as a failed `gh` call would. */
function deps(world: World = {}) {
  const calls: string[] = [];
  const answer = <T>(v: T | Error) => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v));
  return {
    calls,
    api: (path: string) => {
      calls.push(path);
      if (path === PULLS_PATH) return answer('pulls' in world ? world.pulls : [pull()]);
      if (path === RUNS_PATH)
        return answer('runs' in world ? world.runs : { workflow_runs: [ciRun()] });
      return Promise.reject(new Error(`unexpected path ${path}`));
    },
    record: (id: number) => {
      calls.push(`record ${id}`);
      const r = (world.records ?? { 77: `${TREE}\n` })[id];
      return answer(r ?? new Error(`no artifact tested-tree in run ${id}`));
    },
    tree: (sha: string) => {
      calls.push(`tree ${sha}`);
      return answer(world.tree ?? TREE);
    },
  };
}

const push = { repo: REPO, sha: SHA };

describe('ci-same-tree decide: the named cases', () => {
  it('equal trees: skips, and the reason links the covering run and PR', async () => {
    const d = deps();
    const decision = await decide(push, d);
    expect(decision.skip).toBe(true);
    expect(decision.reason).toContain(`[CI run 77](${RUN_URL})`);
    expect(decision.reason).toContain('[PR #296](https://github.com/owner/nook/pull/296)');
    expect(d.calls).toEqual([`tree ${SHA}`, PULLS_PATH, RUNS_PATH, 'record 77']);
  });

  it('different trees (main moved before the merge): full run', async () => {
    const decision = await decide(push, deps({ records: { 77: `${OTHER_TREE}\n` } }));
    expect(decision).toMatchObject({ skip: false });
    expect(decision.reason).toContain('main moved before the merge');
  });

  it('missing PR (a direct push to main): full run', async () => {
    expect(await decide(push, deps({ pulls: [] }))).toMatchObject({ skip: false });
  });

  it('a PR whose merge commit is another commit (pushed directly on top): full run', async () => {
    const pulls = [pull({ merge_commit_sha: 'e'.repeat(40) })];
    expect(await decide(push, deps({ pulls }))).toMatchObject({ skip: false });
  });

  it('two PRs merged as this commit: full run', async () => {
    const pulls = [pull(), pull({ number: 300 })];
    expect(await decide(push, deps({ pulls }))).toMatchObject({ skip: false });
  });

  it('no successful run: full run', async () => {
    expect(await decide(push, deps({ runs: { workflow_runs: [] } }))).toMatchObject({
      skip: false,
    });
    const failed = { workflow_runs: [ciRun({ conclusion: 'failure' })] };
    expect(await decide(push, deps({ runs: failed }))).toMatchObject({ skip: false });
  });

  it('missing record (no artifact, expired or never uploaded): full run', async () => {
    expect(await decide(push, deps({ records: {} }))).toMatchObject({ skip: false });
  });

  it('API errors (HTTP 5xx, rate limit, timeout) at each lookup: full run', async () => {
    for (const message of [
      'HTTP 502',
      'API rate limit exceeded (HTTP 403)',
      'spawn gh ETIMEDOUT',
    ]) {
      const error = new Error(message);
      for (const world of [
        { pulls: error },
        { runs: error },
        { records: { 77: error } },
        { tree: error },
      ] satisfies World[]) {
        const decision = await decide(push, deps(world));
        expect(decision, `${message} ${Object.keys(world)[0]}`).toMatchObject({ skip: false });
        expect(decision.reason).toContain(message);
      }
    }
  });

  it('the latest successful run decides, even when an older one matches', async () => {
    const runs = {
      workflow_runs: [
        ciRun(),
        ciRun({ id: 78, html_url: `${RUN_URL}8`, created_at: '2026-12-20T04:00:00Z' }),
      ],
    };
    const records = { 77: `${TREE}\n`, 78: `${OTHER_TREE}\n` };
    expect(await decide(push, deps({ runs, records }))).toMatchObject({ skip: false });
    const flipped = { 77: `${OTHER_TREE}\n`, 78: `${TREE}\n` };
    expect(await decide(push, deps({ runs, records: flipped }))).toMatchObject({ skip: true });
  });

  it('a later run that failed is passed over for the latest successful one', async () => {
    const runs = {
      workflow_runs: [
        ciRun(),
        ciRun({ id: 79, conclusion: 'failure', created_at: '2026-12-20T05:00:00Z' }),
      ],
    };
    expect(await decide(push, deps({ runs, records: { 77: `${TREE}\n` } }))).toMatchObject({
      skip: true,
    });
  });

  it('runs created at the same time: the higher id decides', async () => {
    const runs = { workflow_runs: [ciRun(), ciRun({ id: 80 })] };
    const records = { 77: `${TREE}\n`, 80: `${OTHER_TREE}\n` };
    expect(await decide(push, deps({ runs, records }))).toMatchObject({ skip: false });
  });

  it('64-hex (sha256 repository) ids compare the same way', async () => {
    const sha = '1'.repeat(64);
    const tree = '2'.repeat(64);
    const d = deps({ tree, pulls: [pull({ merge_commit_sha: sha })], records: { 77: tree } });
    d.api = (path: string) =>
      path === `repos/${REPO}/commits/${sha}/pulls`
        ? Promise.resolve([pull({ merge_commit_sha: sha })])
        : Promise.resolve({ workflow_runs: [ciRun()] });
    expect(await decide({ repo: REPO, sha }, d)).toMatchObject({ skip: true });
  });
});

/** Every way a field can be wrong, as the API's JSON could hand it to us. */
const BAD_VALUES: [string, unknown][] = [
  ['missing', undefined],
  ['null', null],
  ['number', 7],
  ['boolean', true],
  ['array', []],
  ['object', {}],
  ['empty string', ''],
  ['whitespace', '  \t'],
  ['non-ASCII', 'måin—ñ'],
];

/** BAD_VALUES for `field`: a numeric field gets a numeric string as its wrong type. */
const badValues = (field: string): [string, unknown][] =>
  ['number', 'id'].includes(field)
    ? [...BAD_VALUES.filter(([label]) => label !== 'number'), ['numeric string', '296']]
    : BAD_VALUES;

/** `obj` with `key` set to `value`, or left out when `value` is undefined. */
function without(obj: Json, key: string, value: unknown): Json {
  const rest = Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));
  return value === undefined ? rest : { ...rest, [key]: value };
}

describe('ci-same-tree decide: input space (API JSON, records, arguments)', () => {
  // PR fields: each one missing, of the wrong type, empty, whitespace or non-ASCII.
  const pullFields: [string, (v: unknown) => Json][] = [
    ['number', (v) => without(pull(), 'number', v)],
    ['html_url', (v) => without(pull(), 'html_url', v)],
    ['merged_at', (v) => without(pull(), 'merged_at', v)],
    ['merge_commit_sha', (v) => without(pull(), 'merge_commit_sha', v)],
    ['base', (v) => without(pull(), 'base', v)],
    [
      'base.ref',
      (v) => pull({ base: without({ ref: 'main', repo: { full_name: REPO } }, 'ref', v) }),
    ],
    [
      'base.repo',
      (v) => pull({ base: without({ ref: 'main', repo: { full_name: REPO } }, 'repo', v) }),
    ],
    [
      'base.repo.full_name',
      (v) => pull({ base: { ref: 'main', repo: without({}, 'full_name', v) } }),
    ],
    ['head', (v) => without(pull(), 'head', v)],
    ['head.sha', (v) => pull({ head: without({}, 'sha', v) })],
  ];
  for (const [field, make] of pullFields) {
    it(`PR field ${field}: every bad shape is a full run (${BAD_VALUES.length} values)`, async () => {
      for (const [label, value] of badValues(field)) {
        const decision = await decide(push, deps({ pulls: [make(value)] }));
        expect(decision.skip, `${field} ${label}`).toBe(false);
      }
    });
  }

  it('PR values that look right but are not: full run', async () => {
    const cases: Json[] = [
      pull({ base: { ref: 'develop', repo: { full_name: REPO } } }),
      pull({ base: { ref: 'main', repo: { full_name: 'fork/nook' } } }),
      pull({ merge_commit_sha: SHA.toUpperCase() }),
      pull({ head: { sha: HEAD.slice(0, 39) } }),
      pull({ head: { sha: HEAD.toUpperCase() } }),
      pull({ number: 0 }),
      pull({ number: -1 }),
      pull({ number: 1.5 }),
      pull({ number: Number.MAX_SAFE_INTEGER + 2 }),
    ];
    for (const p of cases) {
      expect((await decide(push, deps({ pulls: [p] }))).skip, JSON.stringify(p)).toBe(false);
    }
  });

  it('a PR with extra fields still counts (the API adds fields over time)', async () => {
    const pulls = [pull({ extra: 'x', labels: [{ name: 'factory' }] })];
    expect(await decide(push, deps({ pulls }))).toMatchObject({ skip: true });
  });

  it('a PR list that is not a list of PRs: full run', async () => {
    for (const pulls of [null, {}, 'x', 7, [null], [7], ['x'], [[pull()]], { 0: pull() }]) {
      expect((await decide(push, deps({ pulls }))).skip, JSON.stringify(pulls)).toBe(false);
    }
  });

  const runFields = [
    'id',
    'html_url',
    'event',
    'status',
    'conclusion',
    'head_sha',
    'path',
    'created_at',
  ];
  for (const field of runFields) {
    it(`run field ${field}: every bad shape is a full run (${BAD_VALUES.length} values)`, async () => {
      for (const [label, value] of badValues(field)) {
        const runs = { workflow_runs: [without(ciRun(), field, value)] };
        expect((await decide(push, deps({ runs }))).skip, `${field} ${label}`).toBe(false);
      }
    });
  }

  it('run values that look right but are not: full run', async () => {
    const cases: Json[] = [
      ciRun({ event: 'push' }),
      ciRun({ event: 'pull_request_target' }),
      ciRun({ status: 'in_progress' }),
      ciRun({ conclusion: 'skipped' }),
      ciRun({ conclusion: 'neutral' }),
      ciRun({ head_sha: 'e'.repeat(40) }),
      ciRun({ path: '.github/workflows/smoke-prod.yml' }),
      ciRun({ created_at: 'yesterday' }),
      ciRun({ id: 0 }),
      ciRun({ id: '77' }),
    ];
    for (const r of cases) {
      const runs = { workflow_runs: [r] };
      expect((await decide(push, deps({ runs }))).skip, JSON.stringify(r)).toBe(false);
    }
  });

  it('a run list that is not a run list: full run', async () => {
    for (const runs of [
      null,
      [],
      'x',
      {},
      { workflow_runs: null },
      { workflow_runs: {} },
      { workflow_runs: [null, 7] },
    ]) {
      expect((await decide(push, deps({ runs }))).skip, JSON.stringify(runs)).toBe(false);
    }
  });

  it('records: only one lowercase tree id, with at most one newline, matches', async () => {
    const accepted = [TREE, `${TREE}\n`];
    const refused = [
      '',
      '\n',
      '   ',
      `${TREE}\r\n`,
      `${TREE}\n\n`,
      ` ${TREE}`,
      `${TREE} `,
      TREE.toUpperCase(),
      TREE.slice(0, 39),
      `${TREE}c`,
      `${TREE}\n${TREE}\n`,
      'g'.repeat(40),
      `tree=${TREE}`,
      '$(echo cccc)',
      'c'.repeat(64),
      'ççç',
    ];
    for (const record of accepted) {
      expect(
        (await decide(push, deps({ records: { 77: record } }))).skip,
        JSON.stringify(record),
      ).toBe(true);
    }
    for (const record of refused) {
      expect(
        (await decide(push, deps({ records: { 77: record } }))).skip,
        JSON.stringify(record),
      ).toBe(false);
    }
  });

  it('a local tree that is not a tree id: full run, before any API call', async () => {
    for (const tree of ['', 'fatal: bad revision', TREE.toUpperCase(), `${TREE}\n`]) {
      const d = deps({ tree });
      expect((await decide(push, d)).skip, JSON.stringify(tree)).toBe(false);
      expect(d.calls).toEqual([`tree ${SHA}`]);
    }
  });

  it('bad arguments: full run, with no lookup at all', async () => {
    const cases = [
      { repo: '', sha: SHA },
      { repo: 'owner', sha: SHA },
      { repo: 'owner/nook/extra', sha: SHA },
      { repo: 'owner/nook; rm -rf /', sha: SHA },
      { repo: '../nook', sha: SHA },
      { repo: 'owner/$(id)', sha: SHA },
      { repo: REPO, sha: '' },
      { repo: REPO, sha: 'main' },
      { repo: REPO, sha: SHA.slice(0, 7) },
      { repo: REPO, sha: `${SHA}\n` },
      { repo: REPO, sha: `${SHA};id` },
      { repo: REPO, sha: SHA.toUpperCase() },
    ];
    for (const c of cases) {
      const d = deps();
      expect((await decide(c, d)).skip, JSON.stringify(c)).toBe(false);
      expect(d.calls).toEqual([]);
    }
  });

  it('a dependency that throws synchronously or rejects with a non-Error: full run', async () => {
    const d = deps();
    d.api = () => {
      throw new Error('boom');
    };
    expect(await decide(push, d)).toMatchObject({ skip: false });
    const e = deps();
    e.record = () => Promise.reject('not an error');
    expect(await decide(push, e)).toMatchObject({ skip: false });
    const f = deps({
      records: { 77: new Error('Command failed: gh run download\nno valid artifacts\n') },
    });
    const { reason } = await decide(push, f);
    expect(reason).toBe(
      'Full run: a lookup failed (Command failed: gh run download no valid artifacts).',
    );
  });
});

/**
 * The CLI end to end: a real git repository, and a fake `gh` that answers from a JSON
 * plan (or fails, or hangs) and logs every call.
 */
// Each case spawns node and a node-based fake gh; on a loaded machine that takes seconds.
describe('ci-same-tree CLI', { timeout: 120_000 }, () => {
  const script = new URL('./ci-same-tree.mjs', import.meta.url).pathname;
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const plan = JSON.parse(fs.readFileSync(process.env.FAKE_GH_PLAN, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');
const hang = () => { fs.writeFileSync(process.env.FAKE_GH_PID, String(process.pid)); setInterval(() => {}, 1000); };
if (args[0] === 'api') {
  const route = plan.api[args[3]];
  if (route === 'hang') hang();
  else if (route === undefined || route.fail) { process.stderr.write(route ? route.fail : 'HTTP 404'); process.exit(1); }
  else process.stdout.write(typeof route.raw === 'string' ? route.raw : JSON.stringify(route.json));
} else if (args[0] === 'run' && args[1] === 'download') {
  const d = plan.download;
  if (d === 'hang') hang();
  else if (d.fail) { process.stderr.write(d.fail); process.exit(1); }
  else fs.writeFileSync(path.join(args[args.indexOf('--dir') + 1], 'tested-tree.txt'), d.content);
} else process.exit(2);
`;

  function git(cwd: string, ...args: string[]) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  }

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'ci-same-tree-'));
    dirs.push(dir);
    const repo = join(dir, 'repo');
    spawnSync('git', ['init', '-q', repo]);
    writeFileSync(join(repo, 'f.txt'), 'x\n');
    git(repo, 'add', 'f.txt');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c');
    const sha = git(repo, 'rev-parse', 'HEAD');
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
    const bin = join(dir, 'bin');
    spawnSync('mkdir', [bin]);
    writeFileSync(join(bin, 'gh'), FAKE_GH);
    chmodSync(join(bin, 'gh'), 0o755);
    return { dir, repo, sha, tree, bin };
  }

  function planFor(sha: string, tree: string, over: Json = {}) {
    const runsPath = `repos/${REPO}/actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=${HEAD}&per_page=100`;
    return {
      api: {
        [`repos/${REPO}/commits/${sha}/pulls`]: { json: [pull({ merge_commit_sha: sha })] },
        [runsPath]: { json: { workflow_runs: [ciRun()] } },
      },
      download: { content: `${tree}\n` },
      ...over,
    };
  }

  function runCli(
    env: ReturnType<typeof setup>,
    plan: unknown,
    { args = [REPO, env.sha], timeoutMs }: { args?: string[]; timeoutMs?: string } = {},
  ) {
    const output = join(env.dir, 'output');
    const summary = join(env.dir, 'summary');
    writeFileSync(output, '');
    writeFileSync(summary, '');
    writeFileSync(join(env.dir, 'plan.json'), JSON.stringify(plan));
    const started = Date.now();
    const result = spawnSync('node', [script, ...args], {
      cwd: env.repo,
      env: {
        PATH: `${env.bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        FAKE_GH_PLAN: join(env.dir, 'plan.json'),
        FAKE_GH_LOG: join(env.dir, 'gh.log'),
        FAKE_GH_PID: join(env.dir, 'gh.pid'),
        ...(timeoutMs ? { CI_SAME_TREE_TIMEOUT_MS: timeoutMs } : {}),
      },
      encoding: 'utf8',
    });
    const log = existsSync(join(env.dir, 'gh.log'))
      ? readFileSync(join(env.dir, 'gh.log'), 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as string[])
      : [];
    return {
      status: result.status,
      stdout: result.stdout,
      output: readFileSync(output, 'utf8'),
      summary: readFileSync(summary, 'utf8'),
      log,
      ms: Date.now() - started,
    };
  }

  it('equal trees: skip=true, a summary linking the run, and only GET calls', () => {
    const env = setup();
    const r = runCli(env, planFor(env.sha, env.tree));
    expect(r).toMatchObject({ status: 0, output: 'skip=true\n' });
    expect(r.summary).toContain(`[CI run 77](${RUN_URL})`);
    expect(r.stdout).toContain('::notice::Skipped');
    const apiCalls = r.log.filter((a) => a[0] === 'api');
    expect(apiCalls).toHaveLength(2);
    for (const call of apiCalls) expect(call.slice(0, 3)).toEqual(['api', '--method', 'GET']);
    expect(r.log.find((a) => a[0] === 'run')).toEqual([
      'run',
      'download',
      '77',
      '--repo',
      REPO,
      '--name',
      'tested-tree',
      '--dir',
      expect.any(String),
    ]);
  });

  it('different trees: skip=false, exit 0', () => {
    const env = setup();
    const r = runCli(env, planFor(env.sha, OTHER_TREE));
    expect(r).toMatchObject({ status: 0, output: 'skip=false\n' });
    expect(r.summary).toContain('Full run:');
  });

  it('every failing lookup is skip=false with exit 0', () => {
    const env = setup();
    const base = planFor(env.sha, env.tree);
    const pullsPath = `repos/${REPO}/commits/${env.sha}/pulls`;
    const runsPath = Object.keys(base.api).find((k) => k !== pullsPath) ?? '';
    const plans = {
      'no PR': { ...base, api: { ...base.api, [pullsPath]: { json: [] } } },
      'PR API error': { ...base, api: { ...base.api, [pullsPath]: { fail: 'HTTP 502' } } },
      'rate limit': {
        ...base,
        api: { ...base.api, [pullsPath]: { fail: 'API rate limit exceeded' } },
      },
      'unparsable JSON': { ...base, api: { ...base.api, [pullsPath]: { raw: '<html>oops' } } },
      'empty body': { ...base, api: { ...base.api, [runsPath]: { raw: '' } } },
      'no successful run': {
        ...base,
        api: { ...base.api, [runsPath]: { json: { workflow_runs: [] } } },
      },
      'runs API error': { ...base, api: { ...base.api, [runsPath]: { fail: 'HTTP 500' } } },
      'no record': { ...base, download: { fail: 'no valid artifacts found to download' } },
      'empty record': { ...base, download: { content: '' } },
      'oversized record': { ...base, download: { content: `${env.tree}\n`.repeat(100) } },
    };
    for (const [label, plan] of Object.entries(plans)) {
      const r = runCli(env, plan);
      expect(r, label).toMatchObject({ status: 0, output: 'skip=false\n' });
    }
  });

  it('a commit git cannot resolve: skip=false', () => {
    const env = setup();
    const missing = 'f'.repeat(40);
    const r = runCli(env, planFor(missing, env.tree), { args: [REPO, missing] });
    expect(r).toMatchObject({ status: 0, output: 'skip=false\n' });
    expect(r.log).toEqual([]);
  });

  it('wrong argument count: skip=false, no lookups', () => {
    const env = setup();
    for (const args of [[], [REPO], [REPO, env.sha, 'extra']]) {
      const r = runCli(env, planFor(env.sha, env.tree), { args });
      expect(r, JSON.stringify(args)).toMatchObject({ status: 0, output: 'skip=false\n' });
      expect(r.log).toEqual([]);
    }
  });

  for (const where of ['api', 'download'] as const) {
    it(`a hanging gh (${where}) is killed at the timeout: skip=false`, () => {
      const env = setup();
      const plan = planFor(env.sha, env.tree);
      if (where === 'download') plan.download = 'hang' as never;
      else plan.api[`repos/${REPO}/commits/${env.sha}/pulls`] = 'hang' as never;
      const r = runCli(env, plan, { timeoutMs: '1500' });
      expect(r).toMatchObject({ status: 0, output: 'skip=false\n' });
      expect(r.summary).toContain('Full run: a lookup failed');
      // Under the 30 s default, so the timeout knob is what stopped it.
      expect(r.ms).toBeLessThan(25_000);
      const pid = Number(readFileSync(join(env.dir, 'gh.pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    });
  }

  it('a summary it cannot write after skip=true: exits non-zero (the workflow then runs in full)', () => {
    const env = setup();
    writeFileSync(join(env.dir, 'plan.json'), JSON.stringify(planFor(env.sha, env.tree)));
    const output = join(env.dir, 'output');
    writeFileSync(output, '');
    const r = spawnSync('node', [script, REPO, env.sha], {
      cwd: env.repo,
      env: {
        PATH: `${env.bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(env.dir, 'no-such-dir', 'summary'),
        FAKE_GH_PLAN: join(env.dir, 'plan.json'),
        FAKE_GH_LOG: join(env.dir, 'gh.log'),
        FAKE_GH_PID: join(env.dir, 'gh.pid'),
      },
      encoding: 'utf8',
    });
    expect(readFileSync(output, 'utf8')).toBe('skip=true\n');
    expect(r.status).not.toBe(0);
  });

  it('an output file it cannot write: exits non-zero (the workflow then runs in full)', () => {
    const env = setup();
    const plan = planFor(env.sha, env.tree);
    writeFileSync(join(env.dir, 'plan.json'), JSON.stringify(plan));
    const r = spawnSync('node', [script, REPO, env.sha], {
      cwd: env.repo,
      env: {
        PATH: `${env.bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: join(env.dir, 'no-such-dir', 'output'),
        GITHUB_STEP_SUMMARY: join(env.dir, 'summary'),
        FAKE_GH_PLAN: join(env.dir, 'plan.json'),
        FAKE_GH_LOG: join(env.dir, 'gh.log'),
        FAKE_GH_PID: join(env.dir, 'gh.pid'),
      },
      encoding: 'utf8',
    });
    expect(r.status).not.toBe(0);
  });
});
