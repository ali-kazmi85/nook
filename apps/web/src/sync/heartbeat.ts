import { SyncMessage } from '@nook/shared';

/** How often the client sends a heartbeat (ADR-003 point 7). */
export const HEARTBEAT_INTERVAL_MS = 10_000;
/** Silence after which the socket counts as dead (ADR-003 point 7). */
export const HEARTBEAT_TIMEOUT_MS = 25_000;
/** The heartbeat frame. The gateway answers it with the same byte, to this socket only. */
export const HEARTBEAT_FRAME = Uint8Array.of(SyncMessage.heartbeat);
/** Close code the client uses when it gives up on a silent socket. */
export const DEAD_SOCKET_CLOSE_CODE = 4408;

/** The parts of a browser `WebSocket` the heartbeat uses. */
export interface HeartbeatSocket extends EventTarget {
  readonly readyState: number;
  send(data: Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}

export interface HeartbeatOptions {
  /**
   * Called once when the socket has gone silent. The socket has already been
   * asked to close, but a dead connection may never fire `close`, so the caller
   * should treat it as closed now and reconnect with its normal backoff.
   */
  onDead: () => void;
}

const OPEN = 1;

/**
 * Keeps an open sync socket honest (ADR-003 point 7). On Vercel an idle socket
 * can die without a close frame while `readyState` stays `OPEN`. This sends a
 * heartbeat every 10 s and declares the socket dead once nothing at all
 * (heartbeat reply or any other frame) has arrived for 25 s.
 *
 * A socket only counts as dead if a heartbeat has also gone unanswered for
 * 15 s (timeout minus interval). Background tabs throttle timers, so heartbeats can
 * go out late; this keeps a quiet board in a throttled tab from being taken
 * for a dead socket before the server had a chance to answer.
 *
 * Call it once the socket is open. It stops by itself when the socket closes
 * or is declared dead; the returned function stops it early.
 */
export function startHeartbeat(socket: HeartbeatSocket, options: HeartbeatOptions): () => void {
  const graceMs = HEARTBEAT_TIMEOUT_MS - HEARTBEAT_INTERVAL_MS;
  let lastReceived = performance.now();
  let unansweredSince: number | null = null;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const onMessage = () => {
    lastReceived = performance.now();
    unansweredSince = null;
  };

  const beat = () => {
    if (socket.readyState !== OPEN) return;
    unansweredSince ??= performance.now();
    socket.send(HEARTBEAT_FRAME);
  };

  const check = () => {
    const now = performance.now();
    const silentFor = now - lastReceived;
    const unansweredFor = unansweredSince === null ? 0 : now - unansweredSince;
    if (silentFor >= HEARTBEAT_TIMEOUT_MS && unansweredFor >= graceMs) {
      stop();
      socket.close(DEAD_SOCKET_CLOSE_CODE, 'heartbeat timeout');
      options.onDead();
      return;
    }
    const wait = Math.max(HEARTBEAT_TIMEOUT_MS - silentFor, graceMs - unansweredFor, 0);
    deadline = setTimeout(check, wait);
  };

  const ticker = setInterval(beat, HEARTBEAT_INTERVAL_MS);
  deadline = setTimeout(check, HEARTBEAT_TIMEOUT_MS);
  socket.addEventListener('message', onMessage);
  socket.addEventListener('close', stop);

  function stop() {
    clearInterval(ticker);
    clearTimeout(deadline);
    socket.removeEventListener('message', onMessage);
    socket.removeEventListener('close', stop);
  }

  return stop;
}
