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

export function randomRoom(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}
