import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CHECKPOINT_LANES,
  CHECKPOINT_WALL_MIN,
  DIGEST_GROWTH,
  cleanStart,
  laneClose,
  needsCleanStart,
} from './lane-close.mjs';

// factory/lane-close.mjs (#277, #305): the checkpoint, the digest refresh and the clean-start
// check a lanes run makes after each lane closes, read from lanes.log and `gh pr list`.

const T0 = Date.parse('2026-12-19T10:00:00Z');
const at = (min: number): string => new Date(T0 + min * 60000).toISOString().replace('.000', '');
const now = (min: number): Date => new Date(T0 + min * 60000);
const runLine = (min: number, extra = ''): string =>
  `${at(min)} run lanes=2 picked=#1(ready) overlapping=[] lost=[]${extra}`;
const closed = (min: number, issue: number, tail = ''): string =>
  `${at(min)} #${issue} closed${tail}`;
const checkpoint = (min: number, issue: number): string =>
  `${at(min)} #${issue} checkpoint (6 closed lanes) skill=abc1234`;
const verdict = (lines: string[], min: number, triage = 0) =>
  laneClose(lines.join('\n'), { triage, now: now(min) });

describe('checkpoint', () => {
  it('keeps the documented defaults', () => {
    expect([CHECKPOINT_LANES, CHECKPOINT_WALL_MIN, DIGEST_GROWTH]).toEqual([6, 240, 10]);
  });

  it('a run with more startable issues than 6 keeps refilling past its 6th lane and 4 h', () => {
    // Two lanes, twenty startable issues, a lane closing every 25 minutes. The coordinator
    // (L5) logs `closed`, asks the helper, logs `checkpoint` when told to, and always refills.
    const log = [runLine(0)];
    const queue = Array.from({ length: 18 }, (_, i) => 3 + i);
    const open = [1, 2];
    const taken: { close: number; min: number; reason: string | null }[] = [];
    let min = 0;
    let closes = 0;
    while (open.length > 0) {
      min += 25;
      closes += 1;
      const issue = open.shift() as number;
      log.push(closed(min, issue));
      const v = verdict(log, min);
      // The helper has no refill verdict any more: nothing it says stops a refill.
      expect(v).not.toHaveProperty('refill');
      if (v.checkpoint) {
        log.push(`${at(min)} #${issue} checkpoint (${v.checkpoint_reason}) skill=abc1234`);
        taken.push({ close: closes, min, reason: v.checkpoint_reason });
      }
      const hadWork = queue.length > 0;
      if (hadWork) open.push(queue.shift() as number);
      // No lane is left idle while there is work.
      if (hadWork) expect(open).toHaveLength(2);
    }
    expect(closes).toBe(20);
    expect(queue).toEqual([]);
    expect(taken).toEqual([
      { close: 6, min: 150, reason: '6 closed lanes' },
      { close: 12, min: 300, reason: '6 closed lanes' },
      { close: 18, min: 450, reason: '6 closed lanes' },
    ]);
  });

  it('takes a wall-time checkpoint when lanes close slowly, and keeps going', () => {
    const log = [runLine(0)];
    const taken: string[] = [];
    for (let k = 1; k <= 8; k++) {
      const min = k * 100;
      log.push(closed(min, k));
      const v = verdict(log, min);
      if (v.checkpoint) {
        log.push(checkpoint(min, k));
        taken.push(`${k}: ${v.checkpoint_reason}`);
      }
    }
    expect(taken).toEqual(['3: 4 h wall time', '6: 4 h wall time']);
  });

  it('with no checkpoint yet, counts from the run line', () => {
    const lines = [runLine(0), closed(10, 1), closed(20, 2)];
    expect(verdict(lines, 30)).toMatchObject({
      run_started: '2026-12-19T10:00:00.000Z',
      since: '2026-12-19T10:00:00.000Z',
      since_event: 'run',
      closed: 2,
      elapsed_min: 30,
      checkpoint: false,
      checkpoint_reason: null,
    });
  });

  it.each([
    [5, false, null],
    [6, true, '6 closed lanes'],
    [7, true, '6 closed lanes'],
  ])('%i lanes closed since the last checkpoint: checkpoint %s', (n, want, reason) => {
    const lines = [
      runLine(0),
      ...[1, 2, 3, 4, 5, 6].map((i) => closed(i, i)),
      checkpoint(7, 6),
      ...Array.from({ length: n }, (_, i) => closed(8 + i, 10 + i)),
    ];
    expect(verdict(lines, 30)).toMatchObject({
      since: new Date(now(7)).toISOString(),
      since_event: 'checkpoint',
      run_started: new Date(now(0)).toISOString(),
      closed: n,
      checkpoint: want,
      checkpoint_reason: reason,
    });
  });

  it.each([
    [239, false, null],
    [240, true, '4 h wall time'],
    [600, true, '4 h wall time'],
    [-5, false, null],
  ])('%i minutes after the last checkpoint: checkpoint %s', (min, want, reason) => {
    const lines = [runLine(-500), closed(-400, 1), checkpoint(0, 1), closed(1, 3)];
    expect(verdict(lines, min)).toMatchObject({
      elapsed_min: min,
      closed: 1,
      checkpoint: want,
      checkpoint_reason: reason,
    });
  });

  it('measures wall time from the run line when there is no checkpoint', () => {
    expect(verdict([runLine(0), closed(1, 3)], 240)).toMatchObject({
      elapsed_min: 240,
      checkpoint_reason: '4 h wall time',
    });
    expect(verdict([runLine(0), closed(1, 3)], 239).checkpoint).toBe(false);
  });

  it('names both triggers when both are reached', () => {
    const lines = [runLine(0), ...[1, 2, 3, 4, 5, 6].map((i) => closed(i, i))];
    expect(verdict(lines, 300).checkpoint_reason).toBe('6 closed lanes and 4 h wall time');
  });

  it.each([
    [' checkpoint_lanes=1', 1, 1, true],
    [' checkpoint_lanes=8', 8, 7, false],
    [' checkpoint_lanes=8', 8, 8, true],
    [' checkpoint_lanes=99', 99, 20, false],
    [' cap=2', 6, 3, false],
  ])('takes the lane interval from the run line (%s)', (extra, every, n, want) => {
    const lines = [runLine(0, extra), ...Array.from({ length: n }, (_, i) => closed(1, 10 + i))];
    expect(verdict(lines, 2)).toMatchObject({ checkpoint_lanes: every, checkpoint: want });
  });

  it.each(['0', '100', '-1', 'abc', '', '6.5', '06', '６'])('refuses checkpoint_lanes=%s', (k) => {
    expect(() => verdict([runLine(0, ` checkpoint_lanes=${k}`)], 1)).toThrow(
      /bad checkpoint_lanes/,
    );
  });

  it('counts only closed lanes since the base line, once per issue', () => {
    const lines = [
      runLine(-600),
      ...[1, 2, 3, 4, 5, 6, 7].map((i) => closed(-600 + i, i)),
      `${at(-10)} run end: 7 lanes closed`,
      runLine(0),
      closed(1, 20, '; refill none'),
      closed(2, 20),
      `${at(3)} closed`,
      `${at(4)} #21 closedx`,
      `${at(5)} #22 reclosed`,
      `${at(6)} #23 refill none: clean start (#305)`,
    ];
    expect(verdict(lines, 7)).toMatchObject({ closed: 1, elapsed_min: 7, checkpoint: false });
  });

  it('never falls back to an earlier run or its checkpoints', () => {
    const lines = [
      runLine(-900),
      ...[1, 2, 3, 4, 5, 6].map((i) => closed(-900 + i, i)),
      checkpoint(-890, 6),
      closed(-880, 7),
      checkpoint(-600, 7),
      `${at(-500)} run end: 7 lanes closed`,
      runLine(-100),
      closed(-50, 8),
    ];
    expect(verdict(lines, 0)).toMatchObject({
      since_event: 'run',
      since: new Date(now(-100)).toISOString(),
      closed: 1,
      elapsed_min: 100,
      checkpoint: false,
    });
  });

  it('reads lines the way runs have written them: CRLF, `-` placeholders, junk, blank lines', () => {
    const lines = [
      `${at(-100)} - run lanes=[1,2] overlapping=[] lost=[]`,
      '',
      'not a log line',
      '2026-13-45 #3 closed',
      `${at(-50)}   #4   closed   `,
      `  ${at(-40)} #5 closed`,
      `${at(-30)} #ab closed`,
      `${at(-20)} owner merged #284 (#277)`,
      `${at(-10)} run reflect R29 bumped`,
    ];
    expect(laneClose(lines.join('\r\n'), { triage: 0, now: now(0) })).toMatchObject({
      closed: 2,
      elapsed_min: 100,
    });
  });

  it('refuses a log with no run line, or only run-end lines', () => {
    expect(() => verdict([], 0)).toThrow(/no `run lanes=…` line/);
    expect(() => verdict([`${at(0)} run end: 2 lanes`, closed(1, 3)], 2)).toThrow(/no `run/);
  });

  // Review probes (#277 round 1): a bad time on the current run line must fail, never fall
  // back to an earlier run's line.
  it('probe (a): refuses an offset time on the current run line after an earlier run', () => {
    const lines = [
      runLine(-120),
      ...[1, 2, 3, 4, 5, 6].map((i) => closed(-120 + i, i)),
      '2026-12-19T11:00:00+00:00 run lanes=2 checkpoint_lanes=6 triage=5',
      closed(61, 7),
    ];
    expect(() => verdict(lines, 62)).toThrow(/bad time on the run line: 2026-12-19T11:00:00\+00/);
  });

  it('probe (b): refuses a space-separated time on the current run line', () => {
    const lines = [runLine(0), closed(1, 1), '2026-12-19 11:00:00Z run lanes=2 triage=5'];
    expect(() => verdict(lines, 70)).toThrow(/bad time on the run line: 2026-12-19 11:00:00Z/);
  });

  const BAD_TIMES = [
    'yesterday',
    '2026-12-19T11:00:00',
    '2026-12-19T11:00Z',
    '2026-12-19T11:00:00.Z -',
    '1734606000 #3',
    '  2026/12/19 11:00:00 UTC',
    '2026-12-19T11:00:00+00:00 #4',
    '2026-12-19 11:00:00Z #4',
    '2026-13-45T10:00:00Z #4',
  ];

  it.each(BAD_TIMES)('refuses a run line timed %j, after a good earlier one', (bad) => {
    expect(() =>
      verdict([runLine(0), closed(1, 1), `${bad} run lanes=2`, closed(80, 2)], 90),
    ).toThrow(/bad time on the run line/);
  });

  it.each(BAD_TIMES)(
    'refuses a checkpoint line timed %j, never falling back to an earlier checkpoint or the run line',
    (bad) => {
      const lines = [
        runLine(0),
        ...[1, 2, 3, 4, 5, 6].map((i) => closed(i, i)),
        checkpoint(7, 6),
        closed(8, 7),
        `${bad} checkpoint (6 closed lanes) skill=abc1234`,
        closed(80, 8),
      ];
      expect(() => verdict(lines, 90)).toThrow(/bad time on the checkpoint line/);
    },
  );

  // Review probes (#277 round 2): only a `run lanes=` event starts a run, and only a
  // `checkpoint` event is a checkpoint, not either word inside another event's line.
  it.each([
    '2026-12-19T10:30:00Z #7 refill run lanes=2 failed',
    '2026-12-19T10:30:00Z - note run lanes=2 was wrong',
    '2026-12-19T10:30:00Z #7 reflect run lanes=2',
    '2026-12-19T10:30:00Z #7 blocked: run lanes=2',
    '2026-12-19T10:30:00Z run end lanes=2',
    '2026-12-19T10:30:00Z #7 refill failed lane-close: no `run lanes=…` line',
    '2026-12-19T10:30:00Z RUN lanes=2',
  ])('skips %j as a run start', (other) => {
    const lines = [runLine(0), ...[1, 2, 3, 4, 5, 6].map((i) => closed(i, i)), other];
    expect(verdict(lines, 40)).toMatchObject({ closed: 6, checkpoint: true });
  });

  it.each([
    '2026-12-19T10:30:00Z #7 refill checkpoint next',
    '2026-12-19T10:30:00Z - note checkpoint (6 closed lanes)',
    '2026-12-19T10:30:00Z #7 checkpointed',
    '2026-12-19T10:30:00Z #7 CHECKPOINT (6 closed lanes)',
    '2026-12-19T10:30:00Z #7 refill failed lane-close: bad time on the checkpoint line',
  ])('skips %j as a checkpoint', (other) => {
    const lines = [runLine(0), ...[1, 2, 3, 4, 5, 6].map((i) => closed(i, i)), other];
    expect(verdict(lines, 40)).toMatchObject({ since_event: 'run', closed: 6, checkpoint: true });
  });

  it('takes a checkpoint logged with `-` or no issue number', () => {
    for (const line of [
      `${at(10)} - checkpoint (4 h wall time) skill=abc1234`,
      `${at(10)} checkpoint (4 h wall time) skill=abc1234`,
    ]) {
      expect(verdict([runLine(0), closed(5, 1), line, closed(12, 2)], 20)).toMatchObject({
        since_event: 'checkpoint',
        closed: 1,
        elapsed_min: 10,
      });
    }
  });
});

describe('digest refresh', () => {
  it.each([
    [12, 21, false],
    [12, 22, true],
    [12, 40, true],
    [12, 3, false],
  ])('run line triage=%i, now %i: digest %s', (base, triage, digest) => {
    expect(verdict([runLine(0, ` triage=${base}`)], 1, triage)).toMatchObject({
      triage,
      triage_base: base,
      digest,
    });
  });

  it('measures from the last digest line of this run, across checkpoints, not an earlier run', () => {
    const lines = [
      runLine(-300, ' triage=0'),
      `${at(-200)} #9 digest triage=50`,
      runLine(0, ' triage=10'),
      `${at(1)} #11 digest triage=25`,
      checkpoint(2, 11),
      `${at(2)} #12 digest triage=x`,
      `${at(3)} #12 closed`,
    ];
    expect(verdict(lines, 4, 34)).toMatchObject({ triage_base: 25, digest: false });
    expect(verdict(lines, 4, 35)).toMatchObject({ triage_base: 25, digest: true });
  });

  it.each(['', ' triage=', ' triage=-1', ' triage=many'])(
    'has no base without a valid triage count on the run line (%j)',
    (extra) => {
      expect(verdict([runLine(0, extra)], 1, 500)).toMatchObject({
        triage_base: null,
        digest: false,
      });
    },
  );
});

describe('generated logs', () => {
  // Seeded: earlier runs (with checkpoints), then this run's lines in random order of events,
  // issues and checkpoints.
  function rng(seed: number): () => number {
    let s = seed;
    return () => {
      s = (s * 1103515245 + 12345) % 2 ** 31;
      return s / 2 ** 31;
    };
  }
  const EVENTS = ['start ready t/x', 'report abc', 'round 1 review APPROVE', 'ci 1 pass', 'merged #9'];

  it.each(Array.from({ length: 200 }, (_, i) => i + 1))('seed %i', (seed) => {
    const r = rng(seed);
    const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)] as T;
    const lines: string[] = [];
    for (let k = Math.floor(r() * 3); k > 0; k--) {
      lines.push(runLine(-900 + k), closed(-800, 1 + k), checkpoint(-750, 1 + k));
      lines.push(`${at(-700)} run end`);
    }
    const every = 1 + Math.floor(r() * 9);
    const hasEvery = r() < 0.5;
    const start = -Math.floor(r() * 400);
    lines.push(runLine(start, hasEvery ? ` checkpoint_lanes=${every}` : ''));
    let issues = new Set<number>();
    let base = start;
    let since: 'run' | 'checkpoint' = 'run';
    for (let i = 0; i < 40; i++) {
      const issue = 100 + Math.floor(r() * 12);
      const roll = r();
      if (roll < 0.3) {
        issues.add(issue);
        lines.push(closed(start + i, issue, pick(['', '; refill none', ';'])));
      } else if (roll < 0.35) {
        issues = new Set();
        base = start + i;
        since = 'checkpoint';
        lines.push(checkpoint(base, issue));
      } else {
        lines.push(`${at(start + i)} #${issue} ${pick(EVENTS)}`);
      }
    }
    const v = laneClose(lines.join(pick(['\n', '\r\n'])), { triage: 0, now: now(0) });
    const want = hasEvery ? every : 6;
    expect(v.closed).toBe(issues.size);
    expect(v.checkpoint_lanes).toBe(want);
    expect(v.elapsed_min).toBe(0 - base);
    expect(v.since_event).toBe(since);
    expect(v.checkpoint).toBe(issues.size >= want || 0 - base >= 240);
  });
});

describe('needs clean start', () => {
  it.each([
    ['Needs clean start: yes', true],
    ['needs clean start: YES', true],
    ['Needs clean start:yes', true],
    ['Needs clean start : yes  ', true],
    ['**Needs clean start:** yes', true],
    ['- Needs clean start: yes', true],
    ['* Needs clean start: yes', true],
    ['+ Needs clean start: yes', true],
    ['## Needs clean start: yes', true],
    ['> Needs clean start: yes', true],
    ['Closes #1\r\n\r\nNeeds clean start: yes\r\n', true],
    ['Needs clean start: yse', true],
    ['Needs clean start:', true],
    ['Needs clean start: maybe', true],
    ['Needs clean start: no', false],
    ['Needs clean start: NO ', false],
    ['**Needs clean start:** no', false],
    ['', false],
    ['Closes #1\n\nA summary.', false],
    ['A PR says Needs clean start: yes in its body.', false],
    ['`Needs clean start: yes`', false],
    ['```\nNeeds clean start: yes\n```', false],
    ['~~~md\nNeeds clean start: yes\n~~~', false],
    ['````\n```\nNeeds clean start: yes\n```\n````', false],
    ['```\nunclosed fence\nNeeds clean start: yes', false],
    ['```\ncode\n```\nNeeds clean start: yes', true],
    ['Needs clean start: no\nNeeds clean start: yes', true],
    ['Needs a clean start: yes', false],
  ])('%j → %s', (body, want) => {
    expect(needsCleanStart(body)).toBe(want);
  });
});

describe('clean-start check', () => {
  const since = '2026-12-20T06:26:07Z';
  const pr = (number: number, mergedAt: string, body: string | null) => ({
    number,
    mergedAt,
    body,
  });

  it('lists the PRs merged since the run started that ask for a clean start', () => {
    const prs = [
      pr(320, '2026-12-20T09:00:00Z', 'Closes #305\n\nNeeds clean start: yes'),
      pr(311, '2026-12-20T08:00:00Z', 'Closes #297\n\nNeeds clean start: no'),
      pr(312, '2026-12-20T06:26:07Z', 'Needs clean start: yes'),
      pr(307, '2026-12-20T06:22:31Z', 'Needs clean start: yes'),
      pr(313, '2026-12-20T07:00:00Z', null),
    ];
    expect(cleanStart(JSON.stringify(prs), since)).toEqual({
      since,
      checked: 4,
      clean_start: [312, 320],
    });
    expect(cleanStart('[]', since)).toEqual({ since, checked: 0, clean_start: [] });
  });

  it.each([
    ['', /not JSON/],
    ['gh: error', /not JSON/],
    ['{"number":1}', /not a JSON array/],
    ['[1]', /not a merged PR/],
    ['[null]', /not a merged PR/],
    ['[{"mergedAt":"2026-12-20T07:00:00Z","body":""}]', /not a merged PR/],
    ['[{"number":"1","mergedAt":"2026-12-20T07:00:00Z","body":""}]', /not a merged PR/],
    ['[{"number":1.5,"mergedAt":"2026-12-20T07:00:00Z","body":""}]', /not a merged PR/],
    ['[{"number":0,"mergedAt":"2026-12-20T07:00:00Z","body":""}]', /not a merged PR/],
    ['[{"number":1,"body":""}]', /not a merged PR/],
    ['[{"number":1,"mergedAt":null,"body":""}]', /not a merged PR/],
    ['[{"number":1,"mergedAt":"soon","body":""}]', /not a merged PR/],
    ['[{"number":1,"mergedAt":"2026-12-20T07:00:00Z"}]', /not a merged PR/],
    ['[{"number":1,"mergedAt":"2026-12-20T07:00:00Z","body":7}]', /not a merged PR/],
  ])('refuses %j, so the run drains', (json, error) => {
    expect(() => cleanStart(json, since)).toThrow(error);
  });

  it('refuses a list that may have been cut short at 1000', () => {
    const prs = Array.from({ length: 1000 }, (_, i) => pr(i + 1, '2026-12-20T07:00:00Z', ''));
    expect(() => cleanStart(JSON.stringify(prs), since)).toThrow(/may be cut short/);
    expect(cleanStart(JSON.stringify(prs.slice(1)), since).checked).toBe(999);
  });

  it.each(['', 'yesterday', '2026-13-45T10:00:00Z', '2026-12-20T06:26:07+00:00'])(
    'refuses --since %j',
    (bad) => {
      expect(() => cleanStart('[]', bad)).toThrow(/bad --since/);
    },
  );
});

describe('cli', () => {
  const cli = new URL('./lane-close.mjs', import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), 'nook lane-close $(x) `y`; '));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "lanes 'q'.log");
  writeFileSync(log, [runLine(0, ' triage=5'), closed(1, 3)].join('\n'));
  const prs = join(dir, 'prs "x".json');
  writeFileSync(
    prs,
    JSON.stringify([{ number: 9, mergedAt: at(5), body: 'Needs clean start: yes' }]),
  );
  const run = (args: string[], input?: string) =>
    new Promise<{ code: number; out: string; err: string }>((done) => {
      const child = execFile('node', [cli, ...args], (error, out, err) =>
        done({ code: error ? Number(error.code) : 0, out, err }),
      );
      child.stdin?.end(input ?? '');
    });

  it('prints the verdict as JSON', async () => {
    const res = await run(['--log', log, '--triage', '15', '--now', at(30)]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toEqual({
      run_started: '2026-12-19T10:00:00.000Z',
      since: '2026-12-19T10:00:00.000Z',
      since_event: 'run',
      closed: 1,
      checkpoint_lanes: 6,
      elapsed_min: 30,
      checkpoint_wall_min: 240,
      checkpoint: false,
      checkpoint_reason: null,
      triage: 15,
      triage_base: 5,
      digest: true,
    });
  });

  it('defaults --now to the current time', async () => {
    const res = await run(['--triage', '0', '--log', log]);
    expect(JSON.parse(res.out).elapsed_min).toBeGreaterThan(0);
  });

  it('checks a PR list from a file or stdin, since the run started', async () => {
    const since = '2026-12-19T10:00:00.000Z';
    const fromFile = await run(['--clean-start', prs, '--since', since]);
    expect(fromFile.code).toBe(0);
    expect(JSON.parse(fromFile.out)).toEqual({ since, checked: 1, clean_start: [9] });
    const fromStdin = await run(['--since', since, '--clean-start', '-'], '[]');
    expect(JSON.parse(fromStdin.out)).toEqual({ since, checked: 0, clean_start: [] });
  });

  it('fails the clean-start check on empty stdin (a `gh` that failed in the pipe)', async () => {
    const res = await run(['--clean-start', '-', '--since', at(0)], '');
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/^lane-close: the PR list is not JSON/);
    const missing = await run(['--clean-start', join(dir, 'nope.json'), '--since', at(0)]);
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/^lane-close: ENOENT/);
  });

  it.each([
    [[]],
    [['--log', log]],
    [['--triage', '1']],
    [['--log', '', '--triage', '1']],
    [['--log', log, '--triage']],
    [['--log', log, '--triage', '-1']],
    [['--log', log, '--triage', '1.5']],
    [['--log', log, '--triage', '1e3']],
    [['--log', log, '--triage', ' 1']],
    [['--log', log, '--triage', '']],
    [['--log', log, '--triage', '1', '--triage', '2']],
    [['--log', log, '--triage', '1', '--cap', '3']],
    [['--log', log, '--triage', '1', '--checkpoint-lanes', '3']],
    [['--log', log, '--triage', '1', '--now', 'yesterday']],
    [['--log', log, '--triage', '1', '--now', '2026-12-19T10:00:00+01:00']],
    [['--clean-start', prs]],
    [['--clean-start', '', '--since', at(0)]],
    [['--clean-start', prs, '--since', 'yesterday']],
    [['--clean-start', prs, '--since', at(0), '--log', log]],
    [['--clean-start', prs, '--clean-start', prs, '--since', at(0)]],
    [['--log', log, '--triage', '1', '--clean-start', prs]],
  ])('refuses %j', async (args) => {
    const res = await run(args);
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/^usage: lane-close\.mjs/);
  });

  it('fails on a missing log or one with no run line', async () => {
    const missing = await run(['--log', join(dir, 'nope.log'), '--triage', '1']);
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/^lane-close: ENOENT/);
    const empty = join(dir, 'empty.log');
    writeFileSync(empty, '');
    const none = await run(['--log', empty, '--triage', '1']);
    expect(none.code).toBe(2);
    expect(none.err).toMatch(/no `run lanes=…` line/);
  });
});
