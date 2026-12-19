import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const apiDir = fileURLToPath(new URL('../..', import.meta.url));

/**
 * How long a CLI under test may run before it is killed: far past its usual
 * second or two, so a CPU-starved CI runner still fits (#203), yet short of the
 * Vitest timeout of the tests that wait on it.
 */
export const CHILD_EXIT_TIMEOUT_MS = 20_000;

/** A Vitest timeout for a test that runs one child through {@link runNode}. */
export const CHILD_TEST_TIMEOUT_MS = CHILD_EXIT_TIMEOUT_MS + 10_000;

export interface NodeRun {
  /** The exit code, or null when a signal ended the child. */
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs `node <args>` in apps/api with only the given env (plus PATH), never the
 * caller's database URLs, and resolves once it exits. One Node process, started
 * from this Node's binary: `pnpm exec tsx` boots three (pnpm, the tsx CLI and the
 * node it spawns), which is what pushed these tests past 5 s on a loaded runner,
 * and a timeout kill would reach only pnpm. A child still running after
 * `timeoutMs` is killed and the run rejects, so a hang never passes as a failure exit.
 */
export function runNode(
  args: readonly string[],
  env: Record<string, string>,
  { timeoutMs = CHILD_EXIT_TIMEOUT_MS } = {},
): Promise<NodeRun> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      args,
      {
        cwd: apiDir,
        env: { PATH: process.env.PATH ?? '', ...env },
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, signal: null, stdout, stderr });
          return;
        }
        if (error.killed) {
          reject(
            new Error(
              `node ${args.join(' ')} did not exit within ${timeoutMs} ms\nstdout: ${stdout}\nstderr: ${stderr}`,
            ),
          );
          return;
        }
        if (typeof error.code !== 'number' && error.signal == null) {
          reject(error);
          return;
        }
        resolve({
          code: typeof error.code === 'number' ? error.code : null,
          signal: error.signal ?? null,
          stdout,
          stderr,
        });
      },
    );
  });
}
