import { SyncCloseCode } from '@nook/shared';
import type WebSocket from 'ws';
import {
  HEARTBEAT,
  isHeartbeat,
  openSocket,
  probeFrame,
  randomClientId,
  readProbes,
  type SpikeTarget,
} from './client';

export interface RotateOptions extends SpikeTarget {
  /** Give up waiting for the server's close after this long. */
  timeoutMs: number;
  /** While holding, send a probe to a watcher socket and a heartbeat this often (0 = stay idle). */
  probeEveryMs: number;
  /** An existing board's slug. */
  room: string;
}

/** Liveness of the held socket while waiting for the server's close. */
export interface HoldTimeline {
  probesSent: number;
  probesDelivered: number;
  /** Elapsed ms (since open) when the watcher last received a probe. */
  lastDeliveredMs: number | null;
  /** Heartbeat replies (ADR-003 point 7). */
  pongs: number;
  /** Elapsed ms (since open) of the last heartbeat reply. */
  lastPongMs: number | null;
  /** How the watcher socket, opened alongside, ended (null: still open at the end). */
  watcherCloseCode: number | null;
  watcherConnectedMs: number | null;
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
  hold: HoldTimeline;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function waitForClose(ws: WebSocket, timeoutMs: number) {
  return new Promise<{ code: number; reason: string } | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

const AFTER_ROTATE = 'after-rotate';

function waitForProbe(ws: WebSocket, timeoutMs: number) {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const onMessage = (raw: Buffer) => {
      const probes = readProbes(new Uint8Array(raw)) as { probe?: unknown }[];
      if (!probes.some((p) => p.probe === AFTER_ROTATE)) return;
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
 * While holding, probes through a watcher socket and heartbeats show whether the
 * held connection is still alive end to end, so a silent drop is visible.
 */
export async function runRotate(options: RotateOptions): Promise<RotateResult> {
  const { room } = options;
  const [first, watcher] = await Promise.all([
    openSocket(options, room),
    openSocket(options, room),
  ]);
  const openedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - openedAt);
  const hold: HoldTimeline = {
    probesSent: 0,
    probesDelivered: 0,
    lastDeliveredMs: null,
    pongs: 0,
    lastPongMs: null,
    watcherCloseCode: null,
    watcherConnectedMs: null,
  };
  watcher.ws.on('message', (raw: Buffer) => {
    if (readProbes(new Uint8Array(raw)).length === 0) return;
    hold.probesDelivered += 1;
    hold.lastDeliveredMs = elapsed();
  });
  const watcherClosed = new Promise<void>((resolve) =>
    watcher.ws.once('close', (code) => {
      hold.watcherCloseCode = code;
      hold.watcherConnectedMs = elapsed();
      resolve();
    }),
  );
  first.ws.on('message', (raw: Buffer) => {
    if (!isHeartbeat(new Uint8Array(raw))) return;
    hold.pongs += 1;
    hold.lastPongMs = elapsed();
  });
  const clientId = randomClientId();
  const probe =
    options.probeEveryMs > 0
      ? setInterval(() => {
          if (first.ws.readyState !== first.ws.OPEN) return;
          hold.probesSent += 1;
          first.ws.send(probeFrame(clientId, hold.probesSent, { probe: elapsed() }));
          first.ws.send(HEARTBEAT);
        }, options.probeEveryMs)
      : undefined;

  const closed = await waitForClose(first.ws, options.timeoutMs);
  clearInterval(probe);
  const result: RotateResult = {
    room,
    closeCode: closed?.code ?? null,
    closeReason: closed?.reason ?? '',
    connectedMs: closed ? elapsed() : null,
    reconnectMs: null,
    deliveredAfterReconnect: false,
    hold,
  };
  if (!closed) first.ws.terminate();
  // Give the watcher's own server close a moment to arrive, then stop recording,
  // so our terminate() isn't reported as the watcher's close code.
  await Promise.race([watcherClosed, sleep(2_000)]);
  watcher.ws.removeAllListeners('close');
  watcher.ws.terminate();
  if (closed?.code !== SyncCloseCode.rotate) return result;

  const closedAt = performance.now();
  const second = await openSocket(options, room);
  result.reconnectMs = Math.round(performance.now() - closedAt);
  const peer = await openSocket(options, room);
  const arrived = waitForProbe(peer.ws, 5_000);
  second.ws.send(probeFrame(randomClientId(), 1, { probe: AFTER_ROTATE }));
  result.deliveredAfterReconnect = await arrived;
  second.ws.close();
  peer.ws.close();
  return result;
}
