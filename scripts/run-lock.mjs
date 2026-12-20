// One factory coordinator per checkout (#163). Every /next-task run, with lanes or
// without, takes this lock before it picks and gives it back when it stops, so a second
// session can't resume the first one's in-progress issues into a lane worktree that is
// still in use. The holder is the coordinator's Claude Code session process: `$PPID` of
// the shell a Bash tool call runs in, which must be an ancestor of this command. The lock
// is `factory-run.lock` in the repository's common git dir, so a lane's worktree finds the
// same one. A lock whose session has exited (or whose PID was reused) is taken over.
//
//   node scripts/run-lock.mjs take --session <pid>     take it (again, for the same session)
//   node scripts/run-lock.mjs release --session <pid>  give it back if that session holds it
//   node scripts/run-lock.mjs release --force          remove it, whoever holds it (only a human,
//                                                      for a session that is open but idle)
//   node scripts/run-lock.mjs status                   print who holds it
// Exit codes: 0 done, 1 another live session holds it, 2 a usage or git error.
import { spawnSync } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { acquire, alive, holderFor, readLock, release } from './process-lock.mjs';

const USAGE =
  'usage: run-lock.mjs take --session <pid> | release --session <pid> | release --force | status';
const PID = /^[1-9][0-9]{0,9}$/;

/** @param {number} pid @returns {number | undefined} */
function parentOf(pid) {
  const ps = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' });
  const parent = Number(ps.stdout.trim());
  return ps.status === 0 && Number.isInteger(parent) && parent > 0 ? parent : undefined;
}

/**
 * Whether `pid` (above 1) is this process's parent, or that parent's, and so on.
 * @param {number} pid
 */
function isAncestor(pid) {
  for (let p = parentOf(process.pid); p !== undefined && p > 1; p = parentOf(p)) {
    if (p === pid) return true;
  }
  return false;
}

/** The lock's path: in the common git dir of the checkout this runs in. */
function lockPath() {
  const git = spawnSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
  if (git.status !== 0) throw new Error(`not in a git checkout (${git.stderr.trim()})`);
  return resolve(process.cwd(), git.stdout.trim(), 'factory-run.lock');
}

/** @param {{ pid: number, cwd: string }} h */
const who = (h) => `session PID ${h.pid} (in ${h.cwd})`;

/**
 * @param {string[]} args
 * @returns {Promise<{ code: number, out: string }>}
 */
async function run(args) {
  const [command, flag, value, ...extra] = args;
  const session = flag === '--session' && value !== undefined && PID.test(value);
  const valid =
    extra.length === 0 &&
    ((command === 'take' && session) ||
      (command === 'release' && (session || (flag === '--force' && value === undefined))) ||
      (command === 'status' && flag === undefined));
  if (!valid) return { code: 2, out: USAGE };
  const path = lockPath();
  if (command === 'status') {
    const current = readLock(path);
    if (current === undefined) return { code: 0, out: 'run lock: free' };
    const state = current.holder && alive(current.holder) ? 'held by' : 'left by';
    return {
      code: 0,
      out: `run lock: ${state} ${current.holder ? who(current.holder) : 'nobody'}`,
    };
  }
  if (flag === '--force') {
    const current = readLock(path);
    if (current === undefined) return { code: 0, out: 'run lock: already free' };
    unlinkSync(path);
    return {
      code: 0,
      out: `run lock: removed (it was ${current.holder ? who(current.holder) : 'unreadable'})`,
    };
  }
  const pid = Number(value);
  if (!isAncestor(pid)) {
    return { code: 2, out: `run lock: PID ${pid} isn't a session running this command` };
  }
  const holder = holderFor(pid);
  if (command === 'release') {
    const done = release(path, holder);
    return { code: 0, out: done ? 'run lock: released' : 'run lock: not held by this session' };
  }
  const current = readLock(path)?.holder;
  if (current?.pid === holder.pid && current.started === holder.started) {
    return { code: 0, out: `run lock: already held by this ${who(holder)}` };
  }
  const stale = current && !alive(current) ? ` (taken over from ${who(current)}, gone)` : '';
  try {
    await acquire(path, holder, { name: 'run lock', timeoutMs: 0 });
  } catch (error) {
    const holding = readLock(path)?.holder;
    // Another take is clearing a stale lock (#330): refused like a live holder.
    const breaking = /is being taken over by PID/.test(/** @type {Error} */ (error).message);
    if (!breaking && (!holding || !alive(holding))) throw error;
    return {
      code: 1,
      out:
        `${/** @type {Error} */ (error).message}: another coordinator session is running the ` +
        `factory in this checkout, and only one may. Stop here; a coordinator never removes ` +
        `the lock. A human can remove it, once that session is closed or idle: ` +
        `node scripts/run-lock.mjs release --force`,
    };
  }
  return { code: 0, out: `run lock: taken by ${who(holder)}${stale}` };
}

run(process.argv.slice(2)).then(
  ({ code, out }) => {
    (code === 0 ? process.stdout : process.stderr).write(`${out}\n`);
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`run lock: ${error.message}\n`);
    process.exitCode = 2;
  },
);
