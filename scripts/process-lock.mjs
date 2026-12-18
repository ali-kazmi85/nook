// One perf project at a time on this machine (#163). Lanes, and each lane's QA, run local
// e2e side by side; the frame-rate tests measure CPU, so two at once would fail each other.
// Before the perf project, a setup project takes this lock, waiting while another run holds
// it; its teardown gives it back. The holder is the Playwright runner (the test workers'
// parent), named by PID and start time, so a PID the OS has reused never counts as the
// holder, and a run that died without its teardown leaves a lock the next run takes over.
import { spawnSync } from 'node:child_process';
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

export const PERF_LOCK = '/tmp/nook-e2e-perf.lock';

/** @typedef {{ pid: number, started: string, cwd: string }} Holder */

/**
 * When process `pid` started, as `ps` prints it, or undefined if there is no such process.
 * @param {number} pid
 * @returns {string | undefined}
 */
export function processStart(pid) {
  if (!Number.isInteger(pid) || pid < 1) return undefined;
  const ps = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  const started = ps.status === 0 ? ps.stdout.trim() : '';
  return started === '' ? undefined : started;
}

/**
 * The holder for process `pid` (by default the Playwright runner: this worker's parent).
 * @param {number} [pid]
 * @returns {Holder}
 */
export function holderFor(pid = process.ppid) {
  const started = processStart(pid);
  if (started === undefined) throw new Error(`perf lock: process ${pid} isn't running`);
  return { pid, started, cwd: process.cwd() };
}

/**
 * Whether the process a holder names still runs: the same PID, started at the same time.
 * @param {Holder} holder
 * @param {(pid: number) => string | undefined} [start]
 */
export function alive(holder, start = processStart) {
  return start(holder.pid) === holder.started;
}

/**
 * The lock file's holder, null if its content isn't one, or undefined if there is none.
 * @param {string} path
 * @returns {{ raw: string, holder: Holder | null } | undefined}
 */
function read(path) {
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
 * Removes a lock left by a holder that is gone, whose content was `raw`. It is moved aside
 * first (rename is atomic), so a fresh lock another run took meanwhile is put back, not
 * deleted.
 * @param {string} path
 * @param {string} raw
 * @param {number} pid ours, naming the aside file
 */
function takeOver(path, raw, pid) {
  const aside = `${path}.stale-${pid}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    if (is(error, 'ENOENT')) return;
    throw error;
  }
  try {
    if (readFileSync(aside, 'utf8') !== raw) linkSync(aside, path);
  } catch (error) {
    // EEXIST: a third run took the lock in the instant between the rename and the link.
    if (!is(error, 'EEXIST')) throw error;
  } finally {
    unlinkSync(aside);
  }
}

/**
 * Takes the lock at `path` for `holder`, waiting while a live holder has it.
 * @param {string} path
 * @param {Holder} holder
 * @param {{ timeoutMs?: number, pollMs?: number, isAlive?: (h: Holder) => boolean,
 *   sleep?: (ms: number) => Promise<void>, now?: () => number,
 *   onWait?: (h: Holder) => void }} [options]
 */
export async function acquire(path, holder, options = {}) {
  const {
    timeoutMs = 20 * 60_000,
    pollMs = 2000,
    isAlive = alive,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    onWait = () => {},
  } = options;
  const deadline = now() + timeoutMs;
  const mine = JSON.stringify(holder);
  const temp = `${path}.${holder.pid}`;
  let waitingFor;
  for (;;) {
    writeFileSync(temp, mine);
    try {
      linkSync(temp, path);
      return;
    } catch (error) {
      if (!is(error, 'EEXIST')) throw error;
    } finally {
      unlinkSync(temp);
    }
    const current = read(path);
    if (current === undefined) continue;
    if (current.holder === null || !isAlive(current.holder)) {
      takeOver(path, current.raw, holder.pid);
      continue;
    }
    const { pid, cwd } = current.holder;
    if (now() >= deadline) {
      throw new Error(
        `perf lock: ${path} is still held by PID ${pid} (an e2e run in ${cwd}) after ` +
          `${Math.round(timeoutMs / 1000)} s; its perf project is still running, or stuck`,
      );
    }
    if (waitingFor !== current.raw) onWait(current.holder);
    waitingFor = current.raw;
    await sleep(pollMs);
  }
}

/**
 * Gives the lock back if `holder` has it. Returns whether it did.
 * @param {string} path
 * @param {Holder} holder
 */
export function release(path, holder) {
  const current = read(path);
  if (current?.holder?.pid !== holder.pid || current.holder.started !== holder.started) {
    return false;
  }
  unlinkSync(path);
  return true;
}
