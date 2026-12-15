import { SyncMessage } from '@nook/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import WebSocket from 'ws';
import { INSTANCE_HEADER } from '../sync/gateway';

export interface SpikeTarget {
  /** Deployment origin, e.g. `https://nook-git-branch.vercel.app` or `http://127.0.0.1:3001`. */
  baseUrl: string;
  /** Extra upgrade headers, e.g. `x-vercel-protection-bypass` for protected previews. */
  headers?: Record<string, string>;
}

export function syncUrl({ baseUrl }: SpikeTarget, room: string): string {
  const url = new URL(`/api/sync/${encodeURIComponent(room)}`, baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export interface OpenSocket {
  ws: WebSocket;
  instance: string | undefined;
  connectMs: number;
}

/** Opens a dedicated WebSocket (its own TCP/TLS connection) and times the upgrade. */
export function openSocket(target: SpikeTarget, room: string): Promise<OpenSocket> {
  const started = performance.now();
  const ws = new WebSocket(syncUrl(target, room), { headers: target.headers ?? {} });
  let instance: string | undefined;
  ws.on('upgrade', (res) => {
    const header = res.headers[INSTANCE_HEADER];
    instance = Array.isArray(header) ? header[0] : header;
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, instance, connectMs: performance.now() - started }));
    ws.once('unexpected-response', (_req, res) =>
      reject(new Error(`upgrade failed: HTTP ${res.statusCode}`)),
    );
    ws.once('error', reject);
  });
}

/**
 * Probes travel as awareness frames: the gateway relays those to every other
 * socket on the board (through Redis across instances) without persisting them.
 * Each socket uses its own random awareness client id and a rising clock, and
 * every probe is a JSON object, as the gateway's presence schema requires.
 */
export function probeFrame(clientId: number, clock: number, probe: object): Uint8Array {
  const update = encoding.createEncoder();
  encoding.writeVarUint(update, 1);
  encoding.writeVarUint(update, clientId);
  encoding.writeVarUint(update, clock);
  encoding.writeVarString(update, JSON.stringify(probe));
  const frame = encoding.createEncoder();
  encoding.writeVarUint(frame, SyncMessage.awareness);
  encoding.writeVarUint8Array(frame, encoding.toUint8Array(update));
  return encoding.toUint8Array(frame);
}

/** The probes in an awareness frame; empty for any other frame or a removed state. */
export function readProbes(data: Uint8Array): unknown[] {
  const decoder = decoding.createDecoder(data);
  if (decoding.readVarUint(decoder) !== SyncMessage.awareness) return [];
  const update = decoding.createDecoder(decoding.readVarUint8Array(decoder));
  const probes: unknown[] = [];
  for (let n = decoding.readVarUint(update); n > 0; n -= 1) {
    decoding.readVarUint(update);
    decoding.readVarUint(update);
    const state: unknown = JSON.parse(decoding.readVarString(update));
    if (state !== null) probes.push(state);
  }
  return probes;
}

export const randomClientId = () => Math.floor(Math.random() * 0x7fffffff);

export const HEARTBEAT = Uint8Array.of(SyncMessage.heartbeat);

export const isHeartbeat = (data: Uint8Array) =>
  data.length === 1 && data[0] === SyncMessage.heartbeat;
