
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CHECKPOINT_LANES,
  CHECKPOINT_WALL_MIN,
  DIGEST_GROWTH,
  cleanStart,
  cleanStartMarker,
  laneClose,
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

describe('clean-start marker', () => {
  const NO = 'Needs clean start: no';
  it.each([
    // The exact line, and only it, says no.
    [NO, 'no'],
    ['Closes #1\n\nA summary.\n\nNeeds clean start: no\n', 'no'],
    ['  Needs clean start: no  ', 'no'],
    ['\t Needs clean start: no \t', 'no'],
    ['Closes #1\r\n\r\nNeeds clean start: no\r\n', 'no'],
    ['Needs clean start: no\nNeeds clean start: no', 'no'],
    // No mention at all: the factory-path fallback decides.
    ['', null],
    ['Closes #1\n\nA summary.', null],
    ['A clean start is not needed.', null],
    // An exact no line plus any other mention: yes wins, in either order.
    ['Needs clean start: no\nNeeds clean start: yes', 'yes'],
    ['Needs clean start: yes\nNeeds clean start: no', 'yes'],
    ['Needs clean start: no\r\nNeeds clean start: yes\r\n', 'yes'],
    ['Needs clean start: no\n\nThis PR needs clean start handling.', 'yes'],
    // Yes in any form.
    ['Needs clean start: yes', 'yes'],
    ['needs clean start: YES', 'yes'],
    ['Needs clean start:yes', 'yes'],
    ['Needs clean start : yes  ', 'yes'],
    ['**Needs clean start:** yes', 'yes'],
    ['- Needs clean start: yes', 'yes'],
    ['## Needs clean start: yes', 'yes'],
    ['> Needs clean start: yes', 'yes'],
    ['`Needs clean start: yes`', 'yes'],
    ['A PR says Needs clean start: yes in its body.', 'yes'],
    ['Needs a clean start: yes', 'yes'],
    ['<!-- Needs clean start: yes -->', 'yes'],
    ['```\nNeeds clean start: yes\n```', 'yes'],
    ['~~~md\nNeeds clean start: yes\n~~~', 'yes'],
    // Every other form of no is yes: case, punctuation, formatting, typos, extra words.
    ['Needs clean start: No', 'yes'],
    ['Needs clean start: NO', 'yes'],
    ['needs clean start: no', 'yes'],
    ['Needs clean start: No.', 'yes'],
    ['Needs clean start: no.', 'yes'],
    ['Needs clean start:no', 'yes'],
    ['Needs clean start:  no', 'yes'],
    ['Needs clean start : no', 'yes'],
    ['Needs clean start: no (wording only)', 'yes'],
    ['Needs clean start: nope', 'yes'],
    ['Needs clean start: n0', 'yes'],
    ['Needs clean start:', 'yes'],
    ['Needs clean start: no​', 'yes'],
    ['Needs clean start: no', 'yes'],
    ['**Needs clean start:** no', 'yes'],
    ['Needs clean start: **no**', 'yes'],
    ['Needs clean start: _no_', 'yes'],
    ['Needs clean start: `no`', 'yes'],
    ['`Needs clean start: no`', 'yes'],
    ['2. `Needs clean start: no`', 'yes'],
    ['- Needs clean start: no', 'yes'],
    ['> Needs clean start: no', 'yes'],
    ['## Needs clean start: no', 'yes'],
    ['~~Needs clean start: no~~', 'yes'],
    ['Needs clean start: ~~no~~', 'yes'],
    ['Needs clean start: ~~no~~ yes', 'yes'],
    ['Needs clean start: ~~yes~~ no', 'yes'],
    ['Needs clean start: <del>no</del> yes', 'yes'],
    ['<s>Needs clean start: no</s>', 'yes'],
    ['<!-- Needs clean start: no -->', 'yes'],
    ['<!-- a --> Needs clean start: no', 'yes'],
    ['Needs clean start: no <!-- yes -->', 'yes'],
    ['```Needs clean start: no```', 'yes'],
    // Round 3's code-span probes: an exact no line, then visible yes, reads yes.
    ['Needs clean start: no\nStrip `<s>` tags here.\n\nNeeds clean start: yes', 'yes'],
    ['- `Needs clean start: no` reads no\n- `<!--` opens a comment\n\nNeeds clean start: yes', 'yes'],
    ['Needs clean start: no\nuse `~~` for strike\nNeeds clean start: yes', 'yes'],
    ['Needs clean start: no (wording only)\n\nRemoves the `<s>` and `<del>` handling.\n\nNeeds clean start: yes', 'yes'],
    ['Needs clean start: no\n\nNote: `<!--` handling\n\nNeeds clean start: yes', 'yes'],
    // A bare carriage return doesn't end a line here, so the no line isn't exact.
    ['Needs clean start: no\rNeeds clean start: yes', 'yes'],
    ['x\rNeeds clean start: no', 'yes'],
  ])('%j → %s', (body, want) => {
    expect(cleanStartMarker(body)).toBe(want);
  });

  // Seeded: an exact no line among filler lines reads no; add any mention line (yes, or an
  // odd no) anywhere and it reads yes.
  it('reads yes once any line besides the exact no line mentions the marker (seeded)', () => {
    let seed = 305;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const pick = <T,>(xs: T[]) => xs[rand(xs.length)] as T;
    const filler = ['', 'Closes #1', '## What changed', '- a bullet', '```', '<!--', '-->', '~~', '`code`', 'needs a restart?'];
    const pad = () => pick(['', ' ', '\t', '  ']);
    const others = [
      'Needs clean start: yes',
      'Needs clean start: No',
      '`Needs clean start: no`',
      '~~Needs clean start: no~~',
      'Needs clean start: no.',
      'needs clean start',
      '- Needs clean start: no',
    ];
    for (let i = 0; i < 300; i++) {
      const lines = Array.from({ length: rand(6) }, () => pick(filler));
      lines.splice(rand(lines.length + 1), 0, pad() + NO + pad());
      const eol = pick(['\n', '\r\n']);
      expect(cleanStartMarker(lines.join(eol))).toBe('no');
      lines.splice(rand(lines.length + 1), 0, pick(others));
      expect(cleanStartMarker(lines.join(eol))).toBe('yes');
    }
  });
});

describe('clean-start check', () => {
  const MAIN = 'aaaaaaa';
  const log = (extra = ` main=${MAIN}`) => [runLine(0, extra), closed(1, 3)].join('\n');
  type Commit = { sha: string; subject: string; files: string[] };
  // `git log` prints `<sha>\t<subject>` lines; `git diff-tree -z` NUL-terminated raw paths.
  const gitOut = (commits: Commit[], args: string[]) =>
    args[0] === 'log'
      ? commits.map((c) => `${c.sha}\t${c.subject}\n`).join('')
      : (commits.find((c) => c.sha === args.at(-1))?.files ?? []).map((f) => `${f}\0`).join('');
  const sha = (n: number) => String(n).padStart(40, 'b');
  const merged = (n: number, body: string | null, over: object = {}) =>
    JSON.stringify({ number: n, state: 'MERGED', body, mergeCommit: { oid: sha(n) }, ...over });
  const check = (
    commits: Commit[],
    prs: Record<number, string>,
    text = log(),
  ): { result: ReturnType<typeof cleanStart>; calls: string[][] } => {
    const calls: string[][] = [];
    const result = cleanStart(text, {
      git: (args) => {
        calls.push(['git', ...args]);
        return gitOut(commits, args);
      },
      gh: (args) => {
        calls.push(['gh', ...args]);
        const body = prs[Number(args[2])];
        if (body === undefined) throw new Error('no pull requests found');
        return body;
      },
    });
    return { result, calls };
  };
  const c = (n: number, files: string[], subject = `feat: thing (#${n - 100}) (#${n})`) => ({
    sha: sha(n),
    subject,
    files,
  });

  it('checks every commit on main since the run line, one GET per PR', () => {
    const { result, calls } = check(
      [c(320, ['factory/lane-close.mjs']), c(321, ['apps/web/a.ts'])],
      { 320: merged(320, 'Needs clean start: yes'), 321: merged(321, 'Closes #221') },
    );
    expect(result).toEqual({ run_main: MAIN, checked: 2, clean_start: [320] });
    const diff = (n: number) =>
      ['git', 'diff-tree', '-r', '-z', '--no-renames', '--name-only', `${sha(n)}^`, sha(n)];
    expect(calls).toEqual([
      ['git', 'log', '--first-parent', '--format=%H%x09%s', `${MAIN}..HEAD`],
      diff(320),
      ['gh', 'pr', 'view', '320', '--json', 'number,state,body,mergeCommit'],
      diff(321),
      ['gh', 'pr', 'view', '321', '--json', 'number,state,body,mergeCommit'],
    ]);
  });

  it('with no commits since the run line, checks nothing and asks gh nothing', () => {
    expect(check([], {})).toEqual({ result: { run_main: MAIN, checked: 0, clean_start: [] }, calls: [expect.any(Array)] });
  });

  it.each([
    [['factory/next.sh'], null, true],
    [['.claude/skills/next-task/SKILL.md'], null, true],
    [['.github/workflows/ci.yml'], null, true],
    [['CLAUDE.md'], null, true],
    [['docs/factory.md'], null, true],
    [['scripts/run-lock.mjs'], null, true],
    [['.claude/café.md'], null, true],
    [['factory/a"b.mjs'], null, true],
    [['factory/tab\there.mjs'], null, true],
    [['factory/new\nline.mjs'], null, true],
    [['.CLAUDE/skills/next-task/SKILL.md'], null, true],
    [['Factory/next.sh'], null, true],
    [['apps/web/x.ts', 'factory/pick.jq'], 'Closes #1', true],
    [['factory/next.sh'], 'Needs clean start: no', false],
    [['factory/next.sh'], 'Needs clean start: yes', true],
    [['apps/web/x.ts'], null, false],
    [['apps/web/x.ts'], 'Needs clean start: yes', true],
    [['docs/factory.md.bak', 'xfactory/a', 'docs/architecture.md', 'scripts/other.mjs'], '', false],
    [[], 'Closes #1', false],
  ])('files %j, body %j: clean start %s', (files, body, want) => {
    const { result } = check([c(330, files)], { 330: merged(330, body ?? 'Closes #230') });
    expect(result.clean_start).toEqual(want ? [330] : []);
  });

  it('reads the PR from a merge commit subject too', () => {
    let clean: number[] = [];
    expect(() => {
      clean = check([c(340, ['apps/a.ts'], 'Merge pull request #340 from x/y')], {
        340: merged(340, 'Needs clean start: yes'),
      }).result.clean_start;
    }).not.toThrow();
    expect(clean).toEqual([340]);
  });

  it.each([
    ['no main= on the run line', [], {}, log(''), /no main=<sha> on the run line/],
    ['a bad main=', [], {}, log(' main=HEAD~1'), /no main=<sha>/],
    ['a short main=', [], {}, log(' main=abc'), /no main=<sha>/],
    ['a bad run line', [], {}, `yesterday run lanes=2 main=${MAIN}`, /bad time on the run line/],
    ['a commit with no PR', [c(350, ['a'], 'chore: direct push')], {}, log(), /names no PR/],
    ['a PR gh can’t find (search lag, or an issue number)', [c(351, ['a'])], {}, log(), /PR #351: no pull requests found/],
    ['gh printing no JSON', [c(352, ['a'])], { 352: '' }, log(), /PR #352/],
    ['another PR number', [c(353, ['a'])], { 353: merged(353, '', { number: 354 }) }, log(), /not the merged PR/],
    ['an open PR', [c(355, ['a'])], { 355: merged(355, '', { state: 'OPEN' }) }, log(), /not the merged PR/],
    ['another merge commit', [c(356, ['a'])], { 356: merged(356, '', { mergeCommit: { oid: 'c'.repeat(40) } }) }, log(), /not the merged PR/],
    ['no merge commit', [c(357, ['a'])], { 357: merged(357, '', { mergeCommit: null }) }, log(), /not the merged PR/],
    ['a body that isn’t text', [c(358, ['a'])], { 358: merged(358, null) }, log(), /not the merged PR/],
    ['JSON null', [c(359, ['a'])], { 359: 'null' }, log(), /not the merged PR/],
  ])('refuses %s, so the run drains', (_name, commits, prs, text, error) => {
    expect(() => check(commits as Commit[], prs as Record<number, string>, text as string)).toThrow(error);
  });

  it('refuses when git fails', () => {
    expect(() =>
      cleanStart(log(), {
        git: () => {
          throw new Error('fatal: bad revision');
        },
        gh: () => '',
      }),
    ).toThrow(/bad revision/);
  });

  it('never reads an earlier run’s main=', () => {
    const text = [runLine(-100, ' main=bbbbbbb'), closed(-50, 1), runLine(0), closed(1, 2)].join('\n');
    expect(() => check([], {}, text)).toThrow(/no main=<sha>/);
  });
});

describe('cli', () => {
  const cli = new URL('./lane-close.mjs', import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), 'nook lane-close $(x) `y`; '));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "lanes 'q'.log");
  writeFileSync(log, [runLine(0, ' triage=5'), closed(1, 3)].join('\n'));
  const run = (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
    new Promise<{ code: number; out: string; err: string }>((done) => {
      execFile('node', [cli, ...args], opts, (error, out, err) =>
        done({ code: error ? Number(error.code) : 0, out, err }),
      );
    });

  // A real git repo for `main`, and a `gh` on PATH that serves `pr view` from files. Its
  // tests start several processes each, so they get time to spare under the full `pnpm check` load.
  const repo = join(dir, 'main checkout');
  const fake = join(dir, 'gh prs');
  const bin = join(dir, 'bin');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
    }).trim();
  const commit = (subject: string, file: string) => {
    mkdirSync(join(repo, dirname(file)), { recursive: true });
    writeFileSync(join(repo, file), subject);
    git('add', '-A');
    git('commit', '-q', '-m', subject);
    return git('rev-parse', 'HEAD');
  };
  mkdirSync(repo);
  mkdirSync(fake);
  mkdirSync(bin);
  git('init', '-q', '-b', 'main');
  const base = commit('chore: start (#400)', 'README.md');
  const shaA = commit('feat(factory): a (#301) (#401)', 'factory/x.mjs');
  const shaB = commit('fix(web): b (#302) (#402)', 'apps/web/y.ts');
  // Paths git would C-quote without -z, and a rename out of factory/ (review, #305 round 2).
  const quoted = ['.claude/café.md', 'factory/a"b.mjs', 'factory/tab\there.mjs'].map((file, i) =>
    commit(`feat: q${i} (#${303 + i}) (#${403 + i})`, file),
  );
  git('mv', 'factory/x.mjs', 'apps/moved.mjs');
  git('commit', '-q', '-m', 'refactor: move (#306) (#406)');
  const shaMove = git('rev-parse', 'HEAD');
  const pr = (n: number, oid: string, body: string) =>
    writeFileSync(
      join(fake, `pr-${n}.json`),
      JSON.stringify({ number: n, state: 'MERGED', body, mergeCommit: { oid } }),
    );
  pr(401, shaA, 'Closes #301');
  pr(402, shaB, 'Closes #302');
  quoted.forEach((oid, i) => pr(403 + i, oid, `Closes #${303 + i}`));
  pr(406, shaMove, 'Closes #306');
  writeFileSync(
    join(bin, 'gh'),
    '#!/bin/sh\nf="$FAKE_GH/pr-$3.json"\nif [ "$1 $2" = "pr view" ] && [ -f "$f" ]; then cat "$f"; else echo "no pull requests found" >&2; exit 1; fi\n',
  );
  chmodSync(join(bin, 'gh'), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, FAKE_GH: fake };
  const runLog = join(dir, 'run "main".log');
  writeFileSync(runLog, [runLine(0, ` main=${base.slice(0, 7)}`), closed(1, 3)].join('\n'));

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

  it('checks the commits on main since the run line with git and gh', async () => {
    const res = await run(['--clean-start', '--log', runLog], { cwd: repo, env });
    expect(res.err).toBe('');
    expect(JSON.parse(res.out)).toEqual({
      run_main: base.slice(0, 7),
      checked: 6,
      clean_start: [401, 403, 404, 405, 406],
    });
  }, 30000);

  it('fails the clean-start check when a gh call hangs past the timeout', async () => {
    const slow = join(dir, 'slow bin');
    mkdirSync(slow);
    writeFileSync(join(slow, 'gh'), '#!/bin/sh\nexec sleep 12\n');
    chmodSync(join(slow, 'gh'), 0o755);
    const started = Date.now();
    const res = await run(['--clean-start', '--log', runLog], {
      cwd: repo,
      env: { ...env, PATH: `${slow}:${process.env.PATH ?? ''}`, FACTORY_CLEAN_START_TIMEOUT_MS: '1000' },
    });
    expect(res.code).toBe(2);
    // gh hangs; under load a git call may time out first, which drains just the same.
    expect(res.err).toMatch(/^lane-close: (PR #40\d: )?.*ETIMEDOUT/);
    expect(Date.now() - started).toBeLessThan(10000);
  }, 20000);

  it('fails the clean-start check when gh or git fails, or the log is missing', async () => {
    const noGh = await run(['--clean-start', '--log', runLog], {
      cwd: repo,
      env: { ...env, FAKE_GH: join(dir, 'nowhere') },
    });
    expect(noGh.code).toBe(2);
    expect(noGh.err).toMatch(/^lane-close: PR #406: Command failed: gh pr view 406 .* no pull requests found\n$/);
    const noRepo = await run(['--clean-start', '--log', runLog], { cwd: fake, env });
    expect(noRepo.code).toBe(2);
    expect(noRepo.err).toMatch(/^lane-close: Command failed: git log/);
    const noLog = await run(['--clean-start', '--log', join(dir, 'nope.log')], { cwd: repo, env });
    expect(noLog.code).toBe(2);
    expect(noLog.err).toMatch(/^lane-close: ENOENT/);
  }, 30000);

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
    [['--clean-start']],
    [['--clean-start', '--log']],
    [['--clean-start', '--log', '']],
    [['--log', log, '--clean-start']],
    [['--clean-start', log]],
    [['--clean-start', '--log', log, '--triage', '1']],
    [['--clean-start', '--since', at(0)]],
    [['--log', log, '--triage', '1', '--clean-start', '--log', log]],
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
