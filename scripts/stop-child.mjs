import { once } from 'node:events';

/**
 * Stops a child process the way a host stops an instance: SIGTERM, then SIGKILL if it
 * hasn't exited after `timeoutMs`. Resolves once it has exited.
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<void>}
 */
export async function stopChild(child, { timeoutMs = 10_000 } = {}) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const escalate = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  try {
    await exited;
  } finally {
    clearTimeout(escalate);
  }
}
