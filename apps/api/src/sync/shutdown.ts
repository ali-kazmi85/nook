import type { Server } from 'node:http';
import { errorSummary } from '../log';

/**
 * How long a signal waits for the shutdown before the process goes down anyway:
 * hosts give a short grace period after SIGTERM.
 */
export const SHUTDOWN_TIMEOUT_MS = 2_000;

/**
 * Closes the gateway (its sockets, then its socket slots and Redis connection), then
 * `server`, once however often it is called. The gateway goes first: upgraded
 * sockets keep `server` from ever emitting `close` on its own.
 */
export function shutdownOnce(
  server: Server,
  gateway: { close(): Promise<void> } | null,
): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () =>
    (done ??= (async () => {
      try {
        await gateway?.close();
      } catch (error) {
        console.log(JSON.stringify({ event: 'shutdown_fail', ...errorSummary(error) }));
      }
      await new Promise<void>((resolve) => {
        // Resolves with an error too, when the server already closed.
        server.close(() => resolve());
        server.closeAllConnections();
      });
    })());
}

type SignalProcess = Pick<NodeJS.Process, 'once' | 'off' | 'listenerCount' | 'kill' | 'pid'>;

/**
 * Runs `shutdown` on the first of `signals`, for at most `timeoutMs`. Then, unless
 * someone else also handles the signal (a host runtime), raises it again so the
 * process ends the way it would have without this handler. Returns the function
 * that removes the handlers.
 */
export function shutdownOnSignals(
  shutdown: () => Promise<void>,
  signals: NodeJS.Signals[],
  {
    proc = process,
    timeoutMs = SHUTDOWN_TIMEOUT_MS,
  }: { proc?: SignalProcess; timeoutMs?: number } = {},
): () => void {
  function remove() {
    for (const s of signals) proc.off(s, onSignal);
  }
  function onSignal(signal: NodeJS.Signals) {
    remove();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    void Promise.race([shutdown(), timeout]).finally(() => {
      clearTimeout(timer);
      if (proc.listenerCount(signal) === 0) proc.kill(proc.pid, signal);
    });
  }
  for (const s of signals) proc.once(s, onSignal);
  return remove;
}
