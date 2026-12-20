import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquire, alive, holderFor, processStart, release, type Holder } from './process-lock.mjs';

const lockModule = new URL('./process-lock.mjs', import.meta.url).pathname;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function lockPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nook-process-lock-'));
  dirs.push(dir);
  return join(dir, 'test.lock');
}
const holder = (pid: number, started = `start-${pid}`): Holder => ({
  pid,
  started,
  cwd: `/w/${pid}`,
});
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
/** Only the lock file is left in its folder: no temp or aside files. */
const tidy = (path: string) => expect(readdirSync(join(path, '..'))).toEqual(['test.lock']);
/**
 * Options that never really wait: each poll moves a fake clock on 1 ms, so a lock that is
 * never freed times out after 50 polls instead of hanging the test.
 */
function fast() {
  let clock = 0;
  return {
    pollMs: 1,
    timeoutMs: 50,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
}

describe('process lock: holders', () => {
  it('names this process by PID and start time, and knows it is alive', () => {
    const me = holderFor(process.pid);
    expect(me).toEqual({
      pid: process.pid,
      started: processStart(process.pid),
      cwd: process.cwd(),
    });
    expect(alive(me)).toBe(true);
  });

  it.each([
    [
      'a PID reused by another process (another start time)',
      (h: Holder) => ({ ...h, started: 'Mon Jan  1 00:00:00 2024' }),
    ],
    ['a process that is gone', (h: Holder) => ({ ...h, pid: 2 ** 22 + 12345 })],
  ])('is not alive for %s', (_name, change) => {
    expect(alive(change(holderFor(process.pid)))).toBe(false);
  });

  it.each([[0], [-1], [1.5], [Number.NaN]])('has no start time for PID %s', (pid) => {
    expect(processStart(pid)).toBeUndefined();
  });

  it("refuses to name a process that isn't running", () => {
    expect(() => holderFor(2 ** 22 + 12345)).toThrow("lock: process 4206649 isn't running");
  });
});

describe('process lock: taking and giving back', () => {
  it('takes a free lock at once, and only its holder gives it back', async () => {
    const path = lockPath();
    await acquire(path, holder(10), { ...fast(), isAlive: () => true });
    expect(read(path)).toEqual(holder(10));
    tidy(path);
    expect(release(path, holder(11))).toBe(false);
    expect(release(path, holder(10, 'another start'))).toBe(false);
    expect(read(path)).toEqual(holder(10));
    expect(release(path, holder(10))).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(release(path, holder(10))).toBe(false);
  });

  it('waits while a live holder has it, saying who once, and takes it once released', async () => {
    const path = lockPath();
    await acquire(path, holder(10), fast());
    const waits: Holder[] = [];
    let polls = 0;
    const options = fast();
    await acquire(path, holder(20), {
      ...options,
      isAlive: () => true,
      onWait: (h) => waits.push(h),
      sleep: async (ms) => {
        await options.sleep(ms);
        if (++polls === 3) release(path, holder(10));
      },
    });
    expect(polls).toBe(3);
    expect(waits).toEqual([holder(10)]);
    expect(read(path)).toEqual(holder(20));
    tidy(path);
  });

  it('gives up after the timeout, naming the holder, and leaves its lock alone', async () => {
    const path = lockPath();
    await acquire(path, holder(10), fast());
    let clock = 0;
    const waiting = acquire(path, holder(20), {
      isAlive: () => true,
      timeoutMs: 5000,
      pollMs: 1000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (clock > 60_000) throw new Error('still waiting a minute past the timeout');
      },
    });
    await expect(waiting).rejects.toThrow(
      `lock: ${path} is held by PID 10 (running in /w/10), still after 5 s`,
    );
    expect(read(path)).toEqual(holder(10));
    tidy(path);
  });

  it.each([
    ['a holder that is gone', JSON.stringify(holder(10))],
    ['an empty file', ''],
    ['text that is not JSON', 'locked by me'],
    ['JSON that names no process', '{"pid":"10","started":"x","cwd":"/w"}'],
    ['a negative PID', '{"pid":-1,"started":"x","cwd":"/w"}'],
    ['a missing start time', '{"pid":10,"cwd":"/w"}'],
    ['null', 'null'],
  ])('takes over a lock left by %s', async (_name, content) => {
    const path = lockPath();
    writeFileSync(path, content);
    await acquire(path, holder(20), { ...fast(), isAlive: (h) => h.pid === 20 });
    expect(read(path)).toEqual(holder(20));
    tidy(path);
  });

  it('takes over a lock whose PID was reused by a live process with another start time', async () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ ...holderFor(process.pid), started: 'long ago' }));
    await acquire(path, holder(20), fast());
    expect(read(path)).toEqual(holder(20));
  });

  it('puts back a fresh lock another run took between our check and our takeover', async () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify(holder(10)));
    let swapped = false;
    const waiting = acquire(path, holder(30), {
      ...fast(),
      isAlive: (h) => {
        // While we judge #10 gone, run 20 takes the lock over first.
        if (h.pid === 10 && !swapped) {
          swapped = true;
          writeFileSync(path, JSON.stringify(holder(20)));
          return false;
        }
        return h.pid !== 10;
      },
      timeoutMs: 0,
    });
    await expect(waiting).rejects.toThrow('is held by PID 20');
    expect(read(path)).toEqual(holder(20));
    tidy(path);
  });

  it('never writes through a symlink in its place', async () => {
    const path = lockPath();
    const target = join(path, '..', 'precious');
    writeFileSync(target, 'keep me');
    symlinkSync(target, path);
    await acquire(path, holder(20), fast());
    expect(readFileSync(target, 'utf8')).toBe('keep me');
    expect(read(path)).toEqual(holder(20));
  });
});

/** A node process that takes the lock, logs, holds it `holdMs`, and gives it back. */
function contender(path: string, log: string, holdMs: number) {
  const code = `
    import { appendFileSync } from 'node:fs';
    import { acquire, holderFor, release } from ${JSON.stringify(lockModule)};
    const me = holderFor(process.pid);
    await acquire(${JSON.stringify(path)}, me, { pollMs: 5 });
    appendFileSync(${JSON.stringify(log)}, 'enter ' + process.pid + '\\n');
    await new Promise((r) => setTimeout(r, ${holdMs}));
    appendFileSync(${JSON.stringify(log)}, 'exit ' + process.pid + '\\n');
    if (${holdMs} < 60000) release(${JSON.stringify(path)}, me);
  `;
  return spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' });
}
const exited = (child: ReturnType<typeof spawn>) =>
  new Promise<number | null>((resolve) => child.on('exit', (status) => resolve(status)));

describe('process lock: real processes', () => {
  it('six processes racing for it hold it one at a time', async () => {
    const path = lockPath();
    const log = join(path, '..', 'log');
    const children = Array.from({ length: 6 }, () => contender(path, log, 30));
    expect(await Promise.all(children.map(exited))).toEqual([0, 0, 0, 0, 0, 0]);
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(12);
    for (let i = 0; i < lines.length; i += 2) {
      const pid = lines[i]?.split(' ')[1];
      expect([lines[i], lines[i + 1]]).toEqual([`enter ${pid}`, `exit ${pid}`]);
    }
    expect(existsSync(path)).toBe(false);
  }, 30_000);

  it('a holder killed mid-hold leaves a lock the next run takes over', async () => {
    const path = lockPath();
    const log = join(path, '..', 'log');
    const child = contender(path, log, 600_000);
    // Until it holds the lock or is gone, not for a fixed time: starting node can take
    // seconds when other test runs share the machine (#205).
    let gone = false;
    child.once('exit', () => (gone = true));
    while (!existsSync(log)) {
      if (gone) throw new Error('the contender exited without taking the lock');
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(read(path).pid).toBe(child.pid);
    child.kill('SIGKILL');
    await exited(child);
    await acquire(path, holderFor(process.pid), { pollMs: 5, timeoutMs: 5000 });
    expect(read(path).pid).toBe(process.pid);
  }, 30_000);
});
