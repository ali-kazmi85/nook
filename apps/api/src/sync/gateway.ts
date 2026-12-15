import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { normalizeBoardName } from '@nook/shared';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Bus, BusMessage, Unsubscribe } from './bus';

/** Close code the server uses to rotate a connection before Vercel's 300 s cut-off. */
export const ROTATE_CLOSE_CODE = 4000;
export const DEFAULT_ROTATE_AFTER_MS = 280_000;
/** ADR-007: WebSocket message size limit. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const INSTANCE_HEADER = 'x-nook-instance';
/** Close code for a receiver too slow to drain its send buffer ("try again later"). */
export const SLOW_CONSUMER_CLOSE_CODE = 1013;
/** Unsent bytes a socket may queue before it is dropped as a slow consumer. */
export const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

const SYNC_PATH = /^\/api\/sync\/([^/?#]+)\/?$/;

export type GatewayLog = (event: Record<string, unknown>) => void;

export interface GatewayOptions {
  bus: Bus;
  instanceId?: string;
  rotateAfterMs?: number;
  maxMessageBytes?: number;
  maxBufferedBytes?: number;
  log?: GatewayLog;
}

export interface SyncGateway {
  readonly instanceId: string;
  /** Handles an HTTP upgrade. Returns false if the path isn't a sync route. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  close(): Promise<void>;
}

interface Room {
  sockets: Set<WebSocket>;
  pending: number;
  subscription: Promise<Unsubscribe>;
}

/**
 * Parses `/api/sync/:room` into a room name, or null if it isn't a valid sync
 * URL. The room must already be a normalized board slug (ADR-006), so
 * `/api/sync/Design` can't open a different room from `/api/sync/design`.
 */
export function parseSyncRoom(url: string | undefined): string | null {
  const match = SYNC_PATH.exec(url ?? '');
  if (!match?.[1]) return null;
  let room: string;
  try {
    room = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const normalized = normalizeBoardName(room);
  return normalized.ok && normalized.slug === room ? room : null;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string) {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * Stateless relay: frames from one socket go to every other socket in the same
 * room, on this instance directly and on other instances through the bus.
 */
export function createSyncGateway({
  bus,
  instanceId = randomUUID().slice(0, 8),
  rotateAfterMs = DEFAULT_ROTATE_AFTER_MS,
  maxMessageBytes = MAX_MESSAGE_BYTES,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
  log = (event) => console.log(JSON.stringify(event)),
}: GatewayOptions): SyncGateway {
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxMessageBytes });
  const rooms = new Map<string, Room>();
  const channel = (room: string) => `room:${room}`;

  wss.on('headers', (headers) => headers.push(`${INSTANCE_HEADER}: ${instanceId}`));

  function broadcast(room: Room, data: Uint8Array, except?: WebSocket) {
    for (const peer of room.sockets) {
      if (peer === except || peer.readyState !== peer.OPEN) continue;
      if (peer.bufferedAmount + data.byteLength > maxBufferedBytes) {
        // Don't let one slow receiver grow memory without bound; it re-syncs on reconnect.
        log({ event: 'ws_slow_consumer', instance: instanceId, buffered: peer.bufferedAmount });
        peer.close(SLOW_CONSUMER_CLOSE_CODE, 'slow consumer');
        continue;
      }
      peer.send(data, { binary: true });
    }
  }

  function acquire(name: string): Room {
    const existing = rooms.get(name);
    if (existing) {
      existing.pending += 1;
      return existing;
    }
    const room: Room = { sockets: new Set(), pending: 1, subscription: Promise.resolve(noop) };
    room.subscription = bus.subscribe(channel(name), (message: BusMessage) => {
      if (message.origin !== instanceId) broadcast(room, message.data);
    });
    rooms.set(name, room);
    return room;
  }

  function releaseIfIdle(name: string, room: Room) {
    if (room.sockets.size > 0 || room.pending > 0 || rooms.get(name) !== room) return;
    rooms.delete(name);
    room.subscription.then((unsubscribe) => unsubscribe()).catch(noop);
  }

  function onConnection(ws: WebSocket, name: string, room: Room) {
    const connectedAt = Date.now();
    room.sockets.add(ws);
    log({ event: 'ws_connect', room: name, instance: instanceId, peers: room.sockets.size });

    const rotate = setTimeout(() => ws.close(ROTATE_CLOSE_CODE, 'rotate'), rotateAfterMs);

    ws.on('message', (raw: RawData) => {
      const data = toBytes(raw);
      broadcast(room, data, ws);
      bus.publish(channel(name), { origin: instanceId, data }).catch((error: unknown) => {
        log({ event: 'bus_publish_fail', room: name, instance: instanceId, error: String(error) });
      });
    });

    // ws closes the socket itself (e.g. 1009 for oversize frames); just don't crash.
    ws.on('error', (error) => {
      log({ event: 'ws_error', room: name, instance: instanceId, error: error.message });
    });

    ws.on('close', (code) => {
      clearTimeout(rotate);
      room.sockets.delete(ws);
      log({
        event: 'ws_disconnect',
        room: name,
        instance: instanceId,
        code,
        connected_ms: Date.now() - connectedAt,
      });
      releaseIfIdle(name, room);
    });
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, name: string) {
    const room = acquire(name);
    const abort = () => {
      room.pending -= 1;
      releaseIfIdle(name, room);
    };
    try {
      await room.subscription;
    } catch (error) {
      log({ event: 'bus_subscribe_fail', room: name, instance: instanceId, error: String(error) });
      if (rooms.get(name) === room) rooms.delete(name);
      abort();
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    if (socket.destroyed) {
      abort();
      return;
    }
    socket.once('close', abort);
    wss.handleUpgrade(req, socket, head, (ws) => {
      socket.off('close', abort);
      room.pending -= 1;
      onConnection(ws, name, room);
    });
  }

  return {
    instanceId,
    handleUpgrade(req, socket, head) {
      if (!SYNC_PATH.test(req.url ?? '')) return false;
      const name = parseSyncRoom(req.url);
      if (!name) {
        rejectUpgrade(socket, 400, 'Bad Request');
        return true;
      }
      void upgrade(req, socket, head, name);
      return true;
    },
    async close() {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      const subscriptions = [...rooms.values()].map((room) => room.subscription);
      rooms.clear();
      await Promise.allSettled(subscriptions.map(async (s) => (await s)()));
    },
  };
}

function noop() {
  return Promise.resolve();
}

function toBytes(raw: RawData): Uint8Array {
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
}
