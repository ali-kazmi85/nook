import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { processStart } from './process-lock.mjs';

// scripts/run-lock.mjs (#163) in a throwaway git repo, with sessions played by this test's
// own process and its parent (both ancestors of the command) and by child processes.

const cli = new URL('./run-lock.mjs', import.meta.url).pathname;
const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gitRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nook-run-lock-')));
  dirs.push(dir);
  const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  return dir;
}
const lockOf = (repo: string) => join(repo, '.git', 'factory-run.lock');
const holderIn = (repo: string) => JSON.parse(readFileSync(lockOf(repo), 'utf8'));

function lock(cwd: string, ...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) =>
    execFile('node', [cli, ...args], { cwd }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr }),
    ),
  );
}
const me = String(process.pid);
const parent = String(process.ppid);

/** A "session" that has taken the lock and keeps running until killed. */
async function liveSession(repo: string) {
  const child = spawn('sh', ['-c', `node '${cli}' take --session $$ && exec sleep 120`], {
    cwd: repo,
    stdio: 'ignore',
  });
  children.push(child);
  // Until the lock is there or the session is gone, not for a fixed time: starting node
  // can take seconds when other test runs share the machine (#205).
  let gone = false;
  child.once('exit', () => (gone = true));
  while (!existsSync(lockOf(repo))) {
    if (gone) throw new Error('the session exited without taking the lock');
    await new Promise((r) => setTimeout(r, 10));
  }
  return child;
}

// Each test starts git and node several times over: up to about 7 s alone, and past 30 s
// when another full test run shares the machine and every process start waits (#205).
describe('run lock', { timeout: 120_000 }, () => {
  it('a session takes it, takes it again, and gives it back', async () => {
    const repo = gitRepo();
    expect(await lock(repo, 'status')).toEqual({ code: 0, out: 'run lock: free\n' });
    expect(await lock(repo, 'take', '--session', me)).toEqual({
      code: 0,
      out: `run lock: taken by session PID ${me} (in ${repo})\n`,
    });
    expect(holderIn(repo)).toEqual({
      pid: process.pid,
      started: processStart(process.pid),
      cwd: repo,
    });
    expect((await lock(repo, 'take', '--session', me)).out).toContain(
      'already held by this session',
    );
    expect((await lock(repo, 'status')).out).toBe(
      `run lock: held by session PID ${me} (in ${repo})\n`,
    );
    expect(await lock(repo, 'release', '--session', me)).toEqual({
      code: 0,
      out: 'run lock: released\n',
    });
    expect(existsSync(lockOf(repo))).toBe(false);
  });

  it('refuses a second live session, saying how to release it, and leaves the lock alone', async () => {
    const repo = gitRepo();
    await lock(repo, 'take', '--session', parent);
    const second = await lock(repo, 'take', '--session', me);
    expect(second.code).toBe(1);
    expect(second.out).toContain(`is held by PID ${parent}`);
    expect(second.out).toContain('a coordinator never removes the lock');
    expect(second.out).toContain(
      'A human can remove it, once that session is closed or idle: node scripts/run-lock.mjs release --force',
    );
    expect(await lock(repo, 'release', '--session', me)).toEqual({
      code: 0,
      out: 'run lock: not held by this session\n',
    });
    expect(holderIn(repo).pid).toBe(process.ppid);
  });

  it('a session that crashed leaves a lock the next session takes over', async () => {
    const repo = gitRepo();
    const crashed = await liveSession(repo);
    expect((await lock(repo, 'take', '--session', me)).code).toBe(1);
    crashed.kill('SIGKILL');
    await new Promise((r) => crashed.on('exit', r));
    expect((await lock(repo, 'status')).out).toBe(
      `run lock: left by session PID ${crashed.pid} (in ${repo})\n`,
    );
    const next = await lock(repo, 'take', '--session', me);
    expect(next).toEqual({
      code: 0,
      out: `run lock: taken by session PID ${me} (in ${repo}) (taken over from session PID ${crashed.pid} (in ${repo}), gone)\n`,
    });
  });

  it.each([
    [
      'a PID reused by a live process',
      () => JSON.stringify({ pid: process.pid, started: 'long ago', cwd: '/x' }),
    ],
    ['an unreadable lock', () => 'locked'],
    ['an empty lock', () => ''],
  ])('takes over %s', async (_name, content) => {
    const repo = gitRepo();
    writeFileSync(lockOf(repo), content());
    expect((await lock(repo, 'take', '--session', parent)).code).toBe(0);
    expect(holderIn(repo).pid).toBe(process.ppid);
  });

  it('refuses, once, while another take is clearing a stale lock, and leaves both alone', async () => {
    const repo = gitRepo();
    writeFileSync(lockOf(repo), 'locked');
    // The breaker process-lock takes for this exact stale content, held by a live session.
    const breaker = `${lockOf(repo)}.break-${createHash('sha256').update('locked').digest('hex').slice(0, 16)}`;
    const breaking = { pid: process.ppid, started: processStart(process.ppid), cwd: repo };
    writeFileSync(breaker, JSON.stringify(breaking));
    const take = await lock(repo, 'take', '--session', me);
    expect(take.code).toBe(1);
    expect(take.out).toMatch(
      new RegExp(`^run lock: \\S+ is being taken over by PID ${parent} \\(running in ${repo}\\)`),
    );
    expect(take.out).not.toContain('run lock: run lock:');
    expect(take.out).toContain('a coordinator never removes the lock');
    expect(readFileSync(lockOf(repo), 'utf8')).toBe('locked');
    expect(JSON.parse(readFileSync(breaker, 'utf8'))).toEqual(breaking);
  });

  it('a human removes a live session’s lock with release --force', async () => {
    const repo = gitRepo();
    await liveSession(repo);
    const removed = await lock(repo, 'release', '--force');
    expect(removed.code).toBe(0);
    expect(removed.out).toMatch(/^run lock: removed \(it was session PID \d+ \(in /);
    expect(existsSync(lockOf(repo))).toBe(false);
    expect(await lock(repo, 'release', '--force')).toEqual({
      code: 0,
      out: 'run lock: already free\n',
    });
  });

  it("a lane's worktree shares the main checkout's lock", async () => {
    const repo = gitRepo();
    spawnSync('git', ['worktree', 'add', '-q', '-b', 't/1-x', join(repo, 'lane')], { cwd: repo });
    await lock(repo, 'take', '--session', parent);
    expect((await lock(join(repo, 'lane'), 'take', '--session', me)).code).toBe(1);
    expect((await lock(join(repo, 'lane'), 'take', '--session', parent)).out).toContain(
      'already held',
    );
  });

  it.each([
    [[]],
    [['take']],
    [['take', '--session']],
    [['take', '--session', '']],
    [['take', '--session', '0']],
    [['take', '--session', '-5']],
    [['take', '--session', '12x']],
    [['take', '--session', ' 12']],
    [['take', '--session', '$(echo 12)']],
    [['take', '--session', '12;true']],
    [['take', '--session', '12345678901']],
    [['take', '--force']],
    [['take', '--session', me, 'extra']],
    [['release']],
    [['release', '--force', 'x']],
    [['release', '--session=12']],
    [['status', 'x']],
    [['grab', '--session', me]],
  ])('refuses %j without touching the lock', async (args) => {
    const repo = gitRepo();
    expect(await lock(repo, ...args)).toEqual({
      code: 2,
      out: expect.stringContaining('usage: run-lock.mjs'),
    });
    expect(existsSync(lockOf(repo))).toBe(false);
  });

  it.each([
    ['PID 1', '1'],
    ['a process that is not its ancestor', 'sibling'],
    ['a process that does not exist', '4206649'],
  ])('refuses a session that is %s', async (_name, pid) => {
    const repo = gitRepo();
    let session = pid;
    if (pid === 'sibling') {
      const sibling = spawn('sleep', ['60']);
      children.push(sibling);
      session = String(sibling.pid);
    }
    expect(await lock(repo, 'take', '--session', session)).toEqual({
      code: 2,
      out: `run lock: PID ${session} isn't a session running this command\n`,
    });
    expect(existsSync(lockOf(repo))).toBe(false);
  });

  it('fails outside a git checkout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nook-run-lock-nogit-'));
    dirs.push(dir);
    const result = await lock(dir, 'status');
    expect(result.code).toBe(2);
    expect(result.out).toContain('run lock: not in a git checkout');
  });
});
