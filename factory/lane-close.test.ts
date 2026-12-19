import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DIGEST_GROWTH, RUN_LANE_CAP, RUN_WALL_CAP_MIN, laneClose } from './lane-close.mjs';

// factory/lane-close.mjs (#277): the run cap and the digest refresh a lanes run checks
// after each lane closes, read from lanes.log.

const T0 = Date.parse('2026-12-19T10:00:00Z');
const at = (min: number): string => new Date(T0 + min * 60000).toISOString().replace('.000', '');
const now = (min: number): Date => new Date(T0 + min * 60000);
const runLine = (min: number, extra = ''): string =>
  `${at(min)} run lanes=2 picked=#1(ready) overlapping=[] lost=[]${extra}`;
const closed = (min: number, issue: number, tail = ''): string =>
  `${at(min)} #${issue} closed${tail}`;
const verdict = (lines: string[], min: number, triage = 0) =>
  laneClose(lines.join('\n'), { triage, now: now(min) });

describe('run cap', () => {
  it('keeps the documented defaults', () => {
    expect([RUN_LANE_CAP, RUN_WALL_CAP_MIN, DIGEST_GROWTH]).toEqual([6, 240, 10]);
  });

  it('a run with more startable issues than the cap stops refilling after its 6th closed lane', () => {
    // Two lanes, ten startable issues: each close refills while the helper says so.
    const log = [runLine(0)];
    const queue = [3, 4, 5, 6, 7, 8, 9, 10];
    const open = [1, 2];
    const refills: boolean[] = [];
    let min = 1;
    while (open.length > 0) {
      const issue = open.shift() as number;
      log.push(closed(min, issue));
      const v = verdict(log, min);
      refills.push(v.refill);
      if (v.refill && queue.length > 0) open.push(queue.shift() as number);
      else expect(v.cap_reached).toBe('6 closed lanes');
      min += 1;
    }
    expect(refills).toEqual([true, true, true, true, true, false, false]);
    expect(queue).toEqual([8, 9, 10]);
  });

  it.each([
    [5, true, null],
    [6, false, '6 closed lanes'],
    [7, false, '6 closed lanes'],
  ])('%i closed lanes: refill %s', (n, refill, reached) => {
    const lines = [runLine(0), ...Array.from({ length: n }, (_, i) => closed(i + 1, 10 + i))];
    expect(verdict(lines, 30)).toMatchObject({ closed: n, cap: 6, refill, cap_reached: reached });
  });

  it.each([
    [239, true, null],
    [240, false, '4 h wall time'],
    [600, false, '4 h wall time'],
    [-5, true, null],
  ])('%i minutes after the run line: refill %s', (min, refill, reached) => {
    expect(verdict([runLine(0), closed(1, 3)], min)).toMatchObject({
      elapsed_min: min,
      refill,
      cap_reached: reached,
    });
  });

  it('names both caps when both are reached', () => {
    const lines = [runLine(0), ...[1, 2, 3, 4, 5, 6].map((i) => closed(i, i))];
    expect(verdict(lines, 300).cap_reached).toBe('6 closed lanes and 4 h wall time');
  });

  it.each([
    [' cap=1', 1, 1, false],
    [' cap=8', 8, 7, true],
    [' cap=8', 8, 8, false],
    [' cap=99', 99, 20, true],
  ])('takes the lane cap from the run line (%s)', (extra, cap, n, refill) => {
    const lines = [runLine(0, extra), ...Array.from({ length: n }, (_, i) => closed(1, 10 + i))];
    expect(verdict(lines, 2)).toMatchObject({ cap, refill });
  });

  it.each(['0', '100', '-1', 'abc', '', '6.5', '06', '６'])('refuses cap=%s', (cap) => {
    expect(() => verdict([runLine(0, ` cap=${cap}`)], 1)).toThrow(/bad cap/);
  });

  it('counts only closed lanes since the last run line, once per issue', () => {
    const lines = [
      runLine(-600),
      ...[1, 2, 3, 4, 5, 6, 7].map((i) => closed(-600 + i, i)),
      `${at(-10)} run over (lanes=2; no refill)`,
      runLine(0),
      closed(1, 20, '; refill none'),
      closed(2, 20),
      `${at(3)} closed`,
      `${at(4)} #21 closedx`,
      `${at(5)} #22 reclosed`,
      `${at(6)} #23 refill none: run cap reached (6 closed lanes)`,
    ];
    expect(verdict(lines, 7)).toMatchObject({ closed: 1, elapsed_min: 7, refill: true });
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
    ];
    expect(laneClose(lines.join('\r\n'), { triage: 0, now: now(0) })).toMatchObject({
      closed: 2,
      elapsed_min: 100,
    });
  });

  it('refuses a log with no run line, or only run-over lines', () => {
    expect(() => verdict([], 0)).toThrow(/no `run lanes=…` line/);
    expect(() => verdict([`${at(0)} run over (lanes=2)`, closed(1, 3)], 2)).toThrow(/no `run/);
  });

  // Review probes (#277 round 1): a bad time on the current run line must fail, never fall
  // back to an earlier run's line.
  it('probe (a): refuses an offset time on the current run line after an earlier run', () => {
    const lines = [
      runLine(-120),
      ...[1, 2, 3, 4, 5, 6].map((i) => closed(-120 + i, i)),
      '2026-12-19T11:00:00+00:00 run lanes=2 cap=6 triage=5',
      closed(61, 7),
    ];
    expect(() => verdict(lines, 62)).toThrow(/bad time on the run line: 2026-12-19T11:00:00\+00/);
  });

  it('probe (b): refuses a space-separated time on the current run line', () => {
    const lines = [runLine(0), closed(1, 1), '2026-12-19 11:00:00Z run lanes=2 cap=6 triage=5'];
    expect(() => verdict(lines, 70)).toThrow(/bad time on the run line: 2026-12-19 11:00:00Z/);
  });

  it.each([
    'yesterday run lanes=2',
    '2026-12-19T11:00:00 run lanes=2',
    '2026-12-19T11:00Z run lanes=2',
    '2026-12-19T11:00:00.Z - run lanes=2',
    '1734606000 #3 run lanes=2',
    '  2026/12/19 11:00:00 UTC run  lanes=2',
  ])('refuses %j as the current run line, after a good earlier one', (bad) => {
    expect(() => verdict([runLine(0), closed(1, 1), bad, closed(80, 2)], 90)).toThrow(
      /bad time on the run line/,
    );
  });

  // Review probes (#277 round 2): only a `run lanes=` event starts a run, not `run lanes=`
  // inside another event's line.
  it.each([
    '2026-12-19T10:30:00Z #7 refill run lanes=2 failed',
    '2026-12-19T10:30:00Z - note run lanes=2 was wrong',
    '2026-12-19T10:30:00Z #7 reflect run lanes=2',
    '2026-12-19T10:30:00Z #7 blocked: run lanes=2',
    '2026-12-19T10:30:00Z run over (lanes=2)',
    '2026-12-19T10:30:00Z run end lanes=2',
    '2026-12-19T10:30:00Z #7 refill failed lane-close: no `run lanes=…` line',
    '2026-12-19T10:30:00Z RUN lanes=2',
  ])('skips %j as a run start', (other) => {
    const lines = [runLine(0), ...[1, 2, 3, 4, 5, 6].map((i) => closed(i, i)), other];
    expect(verdict(lines, 40)).toMatchObject({ closed: 6, refill: false });
  });

  it('refuses a run line whose time is shaped right but is no date', () => {
    expect(() => verdict(['2026-13-45T10:00:00Z run lanes=2', closed(1, 3)], 2)).toThrow(
      /bad time on the run line/,
    );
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

  it('measures from the last digest line of this run, not an earlier run', () => {
    const lines = [
      runLine(-300, ' triage=0'),
      `${at(-200)} #9 digest triage=50`,
      runLine(0, ' triage=10'),
      `${at(1)} #11 digest triage=25`,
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
  // Seeded: earlier runs, then this run's lines in random order of events and issues.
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
      lines.push(runLine(-900 + k), closed(-800, 1 + k), `${at(-700)} run over`);
    }
    const cap = 1 + Math.floor(r() * 9);
    const hasCap = r() < 0.5;
    const start = -Math.floor(r() * 400);
    lines.push(runLine(start, hasCap ? ` cap=${cap}` : ''));
    const issues = new Set<number>();
    for (let i = 0; i < 40; i++) {
      const issue = 100 + Math.floor(r() * 12);
      if (r() < 0.3) {
        issues.add(issue);
        lines.push(closed(start + i, issue, pick(['', '; refill none', ';'])));
      } else {
        lines.push(`${at(start + i)} #${issue} ${pick(EVENTS)}`);
      }
    }
    const v = laneClose(lines.join(pick(['\n', '\r\n'])), { triage: 0, now: now(0) });
    const want = hasCap ? cap : 6;
    expect(v.closed).toBe(issues.size);
    expect(v.cap).toBe(want);
    expect(v.elapsed_min).toBe(-start);
    expect(v.refill).toBe(issues.size < want && -start < 240);
  });
});

describe('cli', () => {
  const cli = new URL('./lane-close.mjs', import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), 'nook lane-close $(x) `y`; '));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "lanes 'q'.log");
  writeFileSync(log, [runLine(0, ' triage=5'), closed(1, 3)].join('\n'));
  const run = (args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((done) => {
      execFile('node', [cli, ...args], (error, out, err) =>
        done({ code: error ? Number(error.code) : 0, out, err }),
      );
    });

  it('prints the verdict as JSON', async () => {
    const res = await run(['--log', log, '--triage', '15', '--now', at(30)]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toEqual({
      closed: 1,
      cap: 6,
      elapsed_min: 30,
      wall_cap_min: 240,
      cap_reached: null,
      refill: true,
      triage: 15,
      triage_base: 5,
      digest: true,
    });
  });

  it('defaults --now to the current time', async () => {
    const res = await run(['--triage', '0', '--log', log]);
    expect(JSON.parse(res.out).elapsed_min).toBeGreaterThan(0);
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
    [['--log', log, '--triage', '1', '--now', 'yesterday']],
    [['--log', log, '--triage', '1', '--now', '2026-12-19T10:00:00+01:00']],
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
