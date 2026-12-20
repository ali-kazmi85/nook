// A lock file held by a process (#163): the e2e perf lock (apps/web/e2e/perfLock.ts) and
// the factory's run lock (scripts/run-lock.mjs). The holder is named by PID and start
// time, so a PID the OS has reused never counts as the holder, and a holder that died
// without giving the lock back leaves a lock the next taker takes over.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

/** @typedef {{ pid: number, started: string, cwd: string }} Holder */

/** @typedef {{ status: number | null, stdout: string, error?: Error }} PsResult */

/** @param {string[]} args @returns {PsResult} */
const runPs = (args) => spawnSync('ps', args, { encoding: 'utf8' });

/**
 * When process `pid` started, as `ps` prints it, or undefined if there is no such process.
 * Throws when `ps` can't tell (it didn't start, was killed, or printed nothing yet exited
 * 0): a holder is never judged gone on a failed probe (#330).
 * @param {number} pid
 * @param {(args: string[]) => PsResult} [run]
 * @returns {string | undefined}
 */
export function processStart(pid, run = runPs) {
  if (!Number.isInteger(pid) || pid < 1) return undefined;
  const ps = run(['-o', 'lstart=', '-p', String(pid)]);
  const out = typeof ps.stdout === 'string' ? ps.stdout.trim() : '';
  if (ps.error === undefined && ps.status === 0 && out !== '') return out;
  // ps exits 1, printing no process, when none has that PID (macOS also says why on stderr).
  if (ps.error === undefined && ps.status === 1 && out === '') return undefined;
  const why = ps.error?.message ?? `exit status ${ps.status}`;
  throw new Error(`lock: ps can't tell whether process ${pid} runs (${why})`);
}

/**
 * The holder for process `pid`, which must be running.
 * @param {number} pid
 * @returns {Holder}
 */
export function holderFor(pid) {
  const started = processStart(pid);
  if (started === undefined) throw new Error(`lock: process ${pid} isn't running`);
  return { pid, started, cwd: process.cwd() };
}

/**
 * Whether the process a holder names still runs: the same PID, started at the same time.
 * A probe that fails counts as alive, so the lock is waited for, never taken (#330).
 * @param {Holder} holder
 * @param {(pid: number) => string | undefined} [start]
 */
export function alive(holder, start = processStart) {
  try {
    return start(holder.pid) === holder.started;
  } catch {
    return true;
  }
}

/**
 * The lock file's holder, null if its content isn't one, or undefined if there is none.
 * @param {string} path
 * @returns {{ raw: string, holder: Holder | null } | undefined}
 */
export function readLock(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const h = JSON.parse(raw);
    const valid =
      Number.isInteger(h?.pid) &&
      h.pid > 0 &&
      typeof h.started === 'string' &&
      typeof h.cwd === 'string';
    return { raw, holder: valid ? { pid: h.pid, started: h.started, cwd: h.cwd } : null };
  } catch {
    return { raw, holder: null };
  }
}

/** @param {unknown} error @param {string} code */
const is = (error, code) => /** @type {NodeJS.ErrnoException} */ (error).code === code;

/**
 * Puts a file holding `content` at `path` unless one is there, never half-written: it is
 * written aside, then hard-linked into place. Returns whether it did.
 * @param {string} path
 * @param {string} content
 * @param {number} pid ours, naming the file written aside
 */
function place(path, content, pid) {
  const temp = `${path}.${pid}`;
  writeFileSync(temp, content);
  try {
    linkSync(temp, path);
    return true;
  } catch (error) {
    if (!is(error, 'EEXIST')) throw error;
    return false;
  } finally {
    unlinkSync(temp);
  }
}

/**
 * Removes the lock at `path` if it still holds `raw`, content left by a holder that is gone
 * (#330). Only the run holding this content's breaker, `<path>.break-<hash of raw>` (taken
 * like a lock), may remove it, and it reads the lock again under the breaker first. A gone
 * holder can't take the lock again, so content still equal to `raw` is the stale lock
 * itself, and a fresh lock (another PID or start time) is never removed. A breaker left by
 * a run that died is broken the same way, one level down. Returns the breaker's holder
 * while a live one has it (the caller waits), or undefined once it has done its part.
 * @param {string} path
 * @param {string} raw
 * @param {Holder} holder
 * @param {(h: Holder) => boolean} isAlive
 * @returns {{ raw: string, holder: Holder } | undefined}
 */
function breakStale(path, raw, holder, isAlive) {
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  const breaker = `${path}.break-${hash}`;
  if (place(breaker, JSON.stringify(holder), holder.pid)) {
    try {
      if (readLock(path)?.raw === raw) unlinkSync(path);
    } finally {
      unlinkSync(breaker);
    }
    return undefined;
  }
  const current = readLock(breaker);
  if (current === undefined) return undefined;
  if (current.holder === null || !isAlive(current.holder)) {
    return breakStale(breaker, current.raw, holder, isAlive);
  }
  return { raw: current.raw, holder: current.holder };
}

/**
 * Takes the lock at `path` for `holder`, waiting while a live holder has it. Throws once
 * `timeoutMs` has passed, naming the holder (`name` starts the message).
 * @param {string} path
 * @param {Holder} holder
 * @param {{ name?: string, timeoutMs?: number, pollMs?: number, isAlive?: (h: Holder) => boolean,
 *   sleep?: (ms: number) => Promise<void>, now?: () => number,
 *   onWait?: (h: Holder) => void }} [options]
 */
export async function acquire(path, holder, options = {}) {
  const {
    name = 'lock',
    timeoutMs = 20 * 60_000,
    pollMs = 2000,
    isAlive = alive,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    onWait = () => {},
  } = options;
  const deadline = now() + timeoutMs;
  const mine = JSON.stringify(holder);
  let waitingFor;
  for (;;) {
    if (place(path, mine, holder.pid)) return;
    const current = readLock(path);
    if (current === undefined) continue;
    const live = current.holder !== null && isAlive(current.holder) ? current.holder : null;
    const blocker = live
      ? { raw: current.raw, holder: live }
      : breakStale(path, current.raw, holder, isAlive);
    if (blocker === undefined) continue;
    const { pid, cwd } = blocker.holder;
    if (now() >= deadline) {
      const state = live ? 'held' : 'being taken over';
      throw new Error(
        `${name}: ${path} is ${state} by PID ${pid} (running in ${cwd}), still after ` +
          `${Math.round(timeoutMs / 1000)} s`,
      );
    }
    if (waitingFor !== blocker.raw) onWait(blocker.holder);
    waitingFor = blocker.raw;
    await sleep(pollMs);
  }
}

/**
 * Gives the lock back if `holder` has it. Returns whether it did.
 * @param {string} path
 * @param {Holder} holder
 */
export function release(path, holder) {
  const current = readLock(path);
  if (current?.holder?.pid !== holder.pid || current.holder.started !== holder.started) {
    return false;
  }
  unlinkSync(path);
  return true;
}
