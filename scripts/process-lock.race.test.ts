// Every interleaving of other runs with one waiter's takeover of a stale lock (#330). Each
// filesystem call and liveness check the waiter makes is a point where other runs may act:
// a holder exits, another run takes the lock or gives it back, a breaker dies. node:fs is
// wrapped so those actions run synchronously right after the waiter's call, in one thread,
// so every case replays exactly.
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { acquire, release, type Holder } from './process-lock.mjs';

const hook = vi.hoisted(() => ({ after: undefined as undefined | (() => void) }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const wrap =
    <A extends unknown[], R>(f: (...args: A) => R) =>
    (...args: A): R => {
      try {
        return f(...args);
      } finally {
        hook.after?.();
      }
    };
  const wrapped = {
    ...fs,
    linkSync: wrap(fs.linkSync),
    readFileSync: wrap(fs.readFileSync),
    renameSync: wrap(fs.renameSync),
    unlinkSync: wrap(fs.unlinkSync),
    writeFileSync: wrap(fs.writeFileSync),
  };
  return { ...wrapped, default: wrapped };
});

const root = mkdtempSync(join(tmpdir(), 'nook-process-lock-race-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let cases = 0;

const holder = (pid: number): Holder => ({ pid, started: `start-${pid}`, cwd: `/w/${pid}` });
const [P, Q, R, D, W] = [10, 20, 40, 50, 30];
/** The breaker for P's stale lock, named as breakStale names it: another run (D) may hold it. */
const breakerOf = (path: string) =>
  `${path}.break-${createHash('sha256')
    .update(JSON.stringify(holder(P)))
    .digest('hex')
    .slice(0, 16)}`;

type Start =
  | 'P holds and exits'
  | 'P died holding it'
  | 'a run died breaking it'
  | 'a live run is breaking it';
type Event = 'P exits' | 'Q takes' | 'R takes' | 'Q gives back' | 'D exits';

interface World {
  path: string;
  alive: Set<number>;
  /** Runs whose acquire returned and that haven't given the lock back. */
  believers: Set<number>;
  /** Runs that gave back a lock someone had taken from them. */
  robbed: number[];
}

const isAliveIn = (world: World) => (h: Holder) => world.alive.has(h.pid);

/**
 * Another run tries to take the lock once, without waiting. With a zero timeout, acquire
 * never awaits before it settles, so whether it holds the lock shows at once.
 */
function take(world: World, pid: number): void {
  const mine = JSON.stringify(holder(pid));
  acquire(world.path, holder(pid), { timeoutMs: 0, isAlive: isAliveIn(world) }).catch(() => {});
  let now: string | undefined;
  try {
    now = readFileSync(world.path, 'utf8');
  } catch {
    now = undefined;
  }
  if (now === mine) world.believers.add(pid);
}

function giveBack(world: World, pid: number): void {
  if (!world.believers.has(pid)) return;
  world.believers.delete(pid);
  if (!release(world.path, holder(pid))) world.robbed.push(pid);
}

const events: Record<Event, (world: World) => void> = {
  'P exits': (world) => {
    giveBack(world, P);
    world.alive.delete(P);
  },
  'Q takes': (world) => take(world, Q),
  'R takes': (world) => take(world, R),
  'Q gives back': (world) => {
    giveBack(world, Q);
    world.alive.delete(Q);
  },
  'D exits': (world) => world.alive.delete(D),
};

function setUp(start: Start): World {
  const dir = join(root, start.replaceAll(' ', '-'));
  mkdirSync(dir, { recursive: true });
  for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
  const path = join(dir, 'test.lock');
  const world: World = { path, alive: new Set([Q, R, W]), believers: new Set(), robbed: [] };
  writeFileSync(path, JSON.stringify(holder(P)));
  if (start === 'P holds and exits') {
    world.alive.add(P);
    world.believers.add(P);
  }
  if (start === 'a run died breaking it' || start === 'a live run is breaking it') {
    writeFileSync(breakerOf(path), JSON.stringify(holder(D)));
  }
  if (start === 'a live run is breaking it') world.alive.add(D);
  return world;
}

/**
 * Runs waiter W against `start`, doing `sequence[i]` right after W's point `at[i]`
 * (its filesystem calls and liveness checks, counted from 0), and checks that no two runs
 * ever held the lock at once.
 */
async function replay(start: Start, sequence: Event[], at: number[]) {
  cases++;
  const world = setUp(start);
  let point = 0;
  let inside = false;
  const step = () => {
    if (inside) return;
    inside = true;
    try {
      for (const [i, event] of sequence.entries()) if (at[i] === point) events[event](world);
      point++;
    } finally {
      inside = false;
    }
  };
  let clock = 0;
  const isAlive = isAliveIn(world);
  hook.after = step;
  let wHolds = false;
  try {
    await acquire(world.path, holder(W), {
      pollMs: 1,
      // A few polls past the last event: enough to take a lock freed late, and to show
      // a waiter that would steal one.
      timeoutMs: 3,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      isAlive: (h) => {
        const answer = isAlive(h);
        step();
        return answer;
      },
    }).then(
      () => (wHolds = true),
      () => {},
    );
  } finally {
    hook.after = undefined;
  }
  if (wHolds) world.believers.add(W);
  const label = `${start}: ${sequence.map((event, i) => `${event}@${at[i]}`).join(', ')}`;
  expect(world.robbed, label).toEqual([]);
  const live = [...world.believers].filter((pid) => world.alive.has(pid));
  expect(live.length, label).toBeLessThanOrEqual(1);
  const content = live.length ? readFileSync(world.path, 'utf8') : undefined;
  if (live[0] !== undefined) expect(content, label).toBe(JSON.stringify(holder(live[0])));
  const breaking = start === 'a live run is breaking it' && world.alive.has(D);
  // Nobody else holds it and nobody live is breaking it: the waiter has it.
  if (live.length === 0) expect(breaking, label).toBe(true);
  // No file written aside is left, and no breaker but the live one D may still hold.
  const allowed = ['test.lock', ...(breaking ? [basename(breakerOf(world.path))] : [])];
  for (const file of readdirSync(join(world.path, '..'))) expect(allowed, label).toContain(file);
}

describe('process lock: takeover interleavings', () => {
  it('a stale-lock takeover never removes the lock a run took after it was read (the #330 interleaving)', async () => {
    // W reads P's lock (point 3), P gives it back and exits, Q takes it; W finds P gone;
    // then, at W's next step, R tries to take it. Q keeps it throughout.
    await replay('P holds and exits', ['P exits', 'Q takes', 'R takes'], [3, 3, 5]);
  });

  const starts: Start[] = [
    'P holds and exits',
    'P died holding it',
    'a run died breaking it',
    'a live run is breaking it',
  ];
  const others: Record<Start, Event[]> = {
    'P holds and exits': ['P exits', 'Q takes', 'R takes', 'Q gives back'],
    'P died holding it': ['Q takes', 'R takes', 'Q gives back'],
    'a run died breaking it': ['Q takes', 'R takes', 'Q gives back'],
    'a live run is breaking it': ['Q takes', 'R takes', 'Q gives back', 'D exits'],
  };
  /** Q gives back only a lock it took earlier in the same case. */
  const possible = (sequence: Event[]) =>
    !sequence.includes('Q gives back') ||
    (sequence.indexOf('Q takes') !== -1 &&
      sequence.indexOf('Q takes') < sequence.indexOf('Q gives back'));
  /** W's first round of a takeover, a nested one included, fits in this many points. */
  const POINTS = 16;
  /** Each sequence of distinct events of `length`, in every order. */
  const sequencesOf = (all: Event[], length: number): Event[][] =>
    length === 0
      ? [[]]
      : all.flatMap((e) =>
          sequencesOf(
            all.filter((x) => x !== e),
            length - 1,
          ).map((rest) => [e, ...rest]),
        );

  it.each(starts)(
    'no two runs hold it at once, one or two other runs acting at any points: %s',
    async (start) => {
      const before = cases;
      for (const sequence of [
        ...sequencesOf(others[start], 1),
        ...sequencesOf(others[start], 2),
      ].filter(possible)) {
        for (let a = 0; a < POINTS; a++) {
          if (sequence.length === 1) await replay(start, sequence, [a]);
          else for (let b = a; b < POINTS; b++) await replay(start, sequence, [a, b]);
        }
      }
      expect(cases - before).toBeGreaterThan(400);
    },
    60_000,
  );

  it.each(starts)(
    'no two runs hold it at once, three other runs acting at seeded random points: %s',
    async (start) => {
      // mulberry32: the same 400 cases on every run.
      let seed = 330;
      const random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
      };
      const sequences = sequencesOf(others[start], 3).filter(possible);
      for (let n = 0; n < 400; n++) {
        const sequence = sequences[Math.floor(random() * sequences.length)] ?? [];
        const at = sequence.map(() => Math.floor(random() * POINTS)).sort((x, y) => x - y);
        await replay(start, sequence, at);
      }
    },
    60_000,
  );
});
