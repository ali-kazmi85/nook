import type WebSocket from 'ws';
import { ROTATE_CLOSE_CODE } from '../sync/gateway';
import { openSocket, randomRoom, type SpikeTarget } from './client';

export interface RotateOptions extends SpikeTarget {
  /** Give up waiting for the server's close after this long. */
  timeoutMs: number;
  room?: string;
}

export interface RotateResult {
  room: string;
  closeCode: number | null;
  closeReason: string;
  /** Time from open until the server closed the first connection. */
  connectedMs: number | null;
  /** Time from that close until the replacement socket was open. */
  reconnectMs: number | null;
  /** A message sent on the new socket reached the peer. */
  deliveredAfterReconnect: boolean;
}

function waitForClose(ws: WebSocket, timeoutMs: number) {
  return new Promise<{ code: number; reason: string } | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

function waitForMessage(ws: WebSocket, expected: string, timeoutMs: number) {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const onMessage = (raw: WebSocket.RawData) => {
      if (raw.toString() !== expected) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(true);
    };
    ws.on('message', onMessage);
  });
}

/**
 * Holds one socket open until the server closes it (expected: 4000 `rotate`
 * at ~280 s), reconnects the way the client will (immediately on 4000), then
 * checks that a freshly opened peer receives a message from the new socket.
 */
export async function runRotate(options: RotateOptions): Promise<RotateResult> {
  const room = options.room ?? randomRoom('rotate');
  const first = await openSocket(options, room);
  const openedAt = performance.now();
  const closed = await waitForClose(first.ws, options.timeoutMs);
  const result: RotateResult = {
    room,
    closeCode: closed?.code ?? null,
    closeReason: closed?.reason ?? '',
    connectedMs: closed ? performance.now() - openedAt : null,
    reconnectMs: null,
    deliveredAfterReconnect: false,
  };
  if (!closed) {
    first.ws.terminate();
    return result;
  }
  if (closed.code === ROTATE_CLOSE_CODE) {
    const closedAt = performance.now();
    const second = await openSocket(options, room);
    result.reconnectMs = performance.now() - closedAt;
    const peer = await openSocket(options, room);
    const arrived = waitForMessage(peer.ws, 'after-rotate', 5_000);
    second.ws.send('after-rotate');
    result.deliveredAfterReconnect = await arrived;
    second.ws.close();
    peer.ws.close();
  }
  return result;
}
