import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { stopChild } from './stop-child.mjs';

const children: ChildProcess[] = [];
// Even when a test fails, no child outlives it (one ignoring SIGTERM would hang the run).
afterEach(() => {
  for (const proc of children.splice(0)) if (proc.exitCode === null) proc.kill('SIGKILL');
});

/** A node child that prints `ready` once its SIGTERM handler is in place. */
async function child(onSigterm: string) {
  const proc = spawn(
    process.execPath,
    [
      '-e',
      `process.on('SIGTERM', () => { ${onSigterm} }); console.log('ready'); setInterval(() => {}, 1000);`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  children.push(proc);
  await once(proc.stdout, 'data');
  return proc;
}

describe('stopChild', () => {
  it('stops a child that exits on SIGTERM, without SIGKILL', async () => {
    const proc = await child('process.exit(0)');
    await stopChild(proc, { timeoutMs: 2_000 });
    expect(proc.exitCode).toBe(0);
    expect(proc.signalCode).toBeNull();
  });

  it('kills a child that ignores SIGTERM once the timeout passes', async () => {
    const proc = await child('');
    const started = Date.now();
    await stopChild(proc, { timeoutMs: 300 });
    expect(proc.signalCode).toBe('SIGKILL');
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });

  it('returns at once for a child that already exited', async () => {
    const proc = await child('process.exit(0)');
    proc.kill('SIGTERM');
    await once(proc, 'exit');
    await expect(stopChild(proc)).resolves.toBeUndefined();
  });
});
