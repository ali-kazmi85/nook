import { rateLimitKey } from '../http/rate-limit-key';
import { errorSummary } from '../log';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  MAX_MESSAGE_BYTES,
  MESSAGE_BYTE_BUDGET,
  normalizeBoardName,
  SyncCloseCode,
  SyncMessage,
} from '@nook/shared';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  createMemoryRateLimiter,
  createTokenBucket,
  WS_CONNECTIONS_PER_IP,
  type RateLimiter,
} from '../rate-limit';
import { BEHIND_STALL_MS } from './behind';
import type { Bus } from './bus';
import { BUS_SUBSCRIBE_RETRY, type BusRetry } from './bus-link';
import { refuseOrigin, SAME_ORIGIN_ONLY, type OriginPolicy } from './origin';
import { Room, type GatewayLog } from './room';
import type { SocketSlots } from './socket-slots';
import type { BoardRef, BoardStore } from './store';

export type { GatewayLog };

export const DEFAULT_ROTATE_AFTER_MS = 280_000;
export const INSTANCE_HEADER = 'x-nook-instance';
/** Unsent bytes a socket may queue before it is dropped as a slow consumer. */
export const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/** ADR-004: compact a board once it has more than 500 updates since its snapshot. */
export const COMPACT_AFTER_UPDATES = 500;
/** ADR-004 (amended by #19): ...or once the uncompacted updates reach 4 MB. */
export const COMPACT_AFTER_BYTES = 4 * 1024 * 1024;
/** Minimum time between reloads of a board's live doc on one instance. */
export const RELOAD_INTERVAL_MS = 1_000;
/** How long a new room waits for the other instances on its board to answer (#36). */
export const PEER_REPLY_TIMEOUT_MS = 1_000;
/**
 * A room answers hellos from any one newcomer instance at most this often (#98), so a
 * room opening and closing over and over elsewhere can't flood the bus with presence.
 */
export const WELCOME_INTERVAL_MS = 250;
/** A lone instance still PUBLISHes one frame this often, to notice peers it missed (#36). */
export const ALONE_PROBE_MS = 10_000;
/**
 * At most one presence PUBLISH per board per instance this often: about 10 Hz
 * (ADR-003, #52), however many participants move their cursors.
 */
export const AWARENESS_PUBLISH_MS = 100;
/**
 * A room that failed to reload the board after its bus subscription came back (#90)
 * tries again this often, until it succeeds or the room closes.
 */
export const BUS_RECOVER_RETRY_MS = 5_000;
/**
 * The largest catch-up PUBLISHed as an update (#92); a larger one becomes a reload
 * frame. With room for the frame and bus headers, the PUBLISH stays within 1 MB (the
 * largest frame a client may send), at most Upstash's maximum request size.
 */
export const MAX_CATCH_UP_BYTES = MAX_MESSAGE_BYTES - 1024;
/**
 * Concurrent sockets per client IP: enough for a team behind one NAT (owner's
 * decision, #53), not a botnet's worth. Enforced per instance in-process, and across
 * instances through `socketSlots`.
 */
export const MAX_SOCKETS_PER_IP = 16;

/**
 * Inbound budget per connection (ADR-007, amended by #19): token buckets of
 * `burst` at once, refilled per second. All frames are generous for a client
 * dragging at 120 Hz. Awareness has its own, tighter bucket because clients
 * throttle cursors to 15 Hz (ADR-003) and each frame fans out to every local socket
 * on the board. Its Redis PUBLISHes are coalesced per board (`AWARENESS_PUBLISH_MS`).
 */
export interface MessageBudget {
  messages: number;
  messagesPerSecond: number;
  bytes: number;
  bytesPerSecond: number;
  awareness: number;
  awarenessPerSecond: number;
}

export const DEFAULT_MESSAGE_BUDGET: MessageBudget = {
  messages: 400,
  messagesPerSecond: 200,
  bytes: MESSAGE_BYTE_BUDGET.burst,
  bytesPerSecond: MESSAGE_BYTE_BUDGET.perSecond,
  awareness: 30,
  awarenessPerSecond: 20,
};

const SYNC_PATH = /^\/api\/sync\/([^/]+)\/?$/;

export interface GatewayOptions {
  bus: Bus;
  store: BoardStore;
  /** Connections per client IP (ADR-007: 60/min). Defaults to an in-process limiter. */
  connectionLimiter?: RateLimiter;
  /** Open sockets per client IP on this instance. */
  maxSocketsPerIp?: number;
  /** Open sockets per client IP across all instances (Redis). None: this instance only. */
  socketSlots?: SocketSlots | null;
  /** Take the client IP from `x-forwarded-for`. Only behind a proxy that sets it (Vercel). */
  trustProxy?: boolean;
  /** Browser origins allowed besides the request's own host (ADR-013). */
  originPolicy?: OriginPolicy;
  instanceId?: string;
  rotateAfterMs?: number;
  maxMessageBytes?: number;
  maxBufferedBytes?: number;
  /** A socket behind whose queue doesn't shrink for this long is closed (#175). */
  behindStallMs?: number;
  messageBudget?: MessageBudget;
  compactAfter?: number;
  compactAfterBytes?: number;
  reloadIntervalMs?: number;
  peerReplyTimeoutMs?: number;
  aloneProbeMs?: number;
  awarenessPublishMs?: number;
  recoverRetryMs?: number;
  maxCatchUpBytes?: number;
  busRetry?: BusRetry;
  welcomeIntervalMs?: number;
  waitUntil?: (promise: Promise<unknown>) => void;
  log?: GatewayLog;
}

export interface SyncGateway {
  readonly instanceId: string;
  /** Handles an HTTP upgrade. Returns false if the path isn't a sync route. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  close(): Promise<void>;
}

/** The path of a request URL, ignoring any query string or fragment. */
function pathnameOf(url: string | undefined): string | null {
  try {
    return new URL(url ?? '', 'http://gateway.invalid').pathname;
  } catch {
    return null;
  }
}

/**
 * Parses `/api/sync/:slug` (query strings allowed) into a board slug, or null if
 * it isn't a valid sync URL. The slug must already be normalized (ADR-006), so
 * `/api/sync/Design` can't open a different board from `/api/sync/design`.
 */
export function parseSyncSlug(url: string | undefined): string | null {
  const match = SYNC_PATH.exec(pathnameOf(url) ?? '');
  if (!match?.[1]) return null;
  let slug: string;
  try {
    slug = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const normalized = normalizeBoardName(slug);
  return normalized.ok && normalized.slug === slug ? slug : null;
}

function isSyncPath(url: string | undefined): boolean {
  return pathnameOf(url)?.startsWith('/api/sync/') ?? false;
}

/** The client address. Limits count it under `rateLimitKey` (an IPv6 /64, #56). */
export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const header = req.headers['x-forwarded-for'];
    const first = (Array.isArray(header) ? header[0] : header)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function rejectUpgrade(socket: Duplex, status: number, reason: string) {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * The realtime gateway (ADR-003): y-protocols sync and awareness per board,
 * persisted to Postgres and fanned out across instances through the bus.
 */
export function createSyncGateway({
  bus,
  store,
  connectionLimiter = createMemoryRateLimiter(WS_CONNECTIONS_PER_IP),
  maxSocketsPerIp = MAX_SOCKETS_PER_IP,
  socketSlots = null,
  trustProxy = false,
  originPolicy = SAME_ORIGIN_ONLY,
  instanceId = randomUUID().slice(0, 8),
  rotateAfterMs = DEFAULT_ROTATE_AFTER_MS,
  maxMessageBytes = MAX_MESSAGE_BYTES,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
  behindStallMs = BEHIND_STALL_MS,
  messageBudget = DEFAULT_MESSAGE_BUDGET,
  compactAfter = COMPACT_AFTER_UPDATES,
  compactAfterBytes = COMPACT_AFTER_BYTES,
  reloadIntervalMs = RELOAD_INTERVAL_MS,
  peerReplyTimeoutMs = PEER_REPLY_TIMEOUT_MS,
  aloneProbeMs = ALONE_PROBE_MS,
  awarenessPublishMs = AWARENESS_PUBLISH_MS,
  recoverRetryMs = BUS_RECOVER_RETRY_MS,
  maxCatchUpBytes = MAX_CATCH_UP_BYTES,
  busRetry = BUS_SUBSCRIBE_RETRY,
  welcomeIntervalMs = WELCOME_INTERVAL_MS,
  waitUntil = () => undefined,
  log = (event) => console.log(JSON.stringify(event)),
}: GatewayOptions): SyncGateway {
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxMessageBytes });
  const rooms = new Map<string, Room>();
  const socketsPerIp = new Map<string, number>();

  wss.on('headers', (headers) => headers.push(`${INSTANCE_HEADER}: ${instanceId}`));

  function acquire(board: BoardRef): Room {
    let room = rooms.get(board.id);
    if (!room) {
      room = new Room({
        board,
        store,
        bus,
        instanceId,
        log,
        maxBufferedBytes,
        behindStallMs,
        compactAfter,
        compactAfterBytes,
        reloadIntervalMs,
        peerReplyTimeoutMs,
        aloneProbeMs,
        awarenessPublishMs,
        recoverRetryMs,
        maxCatchUpBytes,
        busRetry,
        welcomeIntervalMs,
        waitUntil,
      });
      rooms.set(board.id, room);
    }
    room.pending += 1;
    return room;
  }

  /** Tears the room down once its last socket has left and its queued updates are stored. */
  function releaseIfIdle(id: string, room: Room) {
    if (!room.idle || rooms.get(id) !== room) return;
    void room.drained().then(() => {
      if (!room.idle || rooms.get(id) !== room) return;
      rooms.delete(id);
      void room.close();
    });
  }

  function onConnection(ws: WebSocket, board: BoardRef, room: Room) {
    const connectedAt = Date.now();
    const messages = createTokenBucket(messageBudget.messages, messageBudget.messagesPerSecond);
    const bytes = createTokenBucket(messageBudget.bytes, messageBudget.bytesPerSecond);
    const awareness = createTokenBucket(messageBudget.awareness, messageBudget.awarenessPerSecond);
    const base = { board: board.id, instance: instanceId };
    const rotate = setTimeout(() => ws.close(SyncCloseCode.rotate, 'rotate'), rotateAfterMs);

    ws.on('message', (raw: RawData) => {
      if (ws.readyState !== ws.OPEN) return;
      const data = toBytes(raw);
      const isAwareness = data[0] === SyncMessage.awareness;
      if (
        !messages.take(1) ||
        !bytes.take(data.byteLength) ||
        (isAwareness && !awareness.take(1))
      ) {
        log({ event: 'ws_rate_limited', ...base });
        ws.close(SyncCloseCode.rateLimited, 'rate limited');
        return;
      }
      room.receive(ws, data);
    });

    // ws closes the socket itself (e.g. 1009 for oversize frames); just don't crash.
    ws.on('error', (error) => log({ event: 'ws_error', ...base, error: error.message }));

    ws.on('close', (code) => {
      clearTimeout(rotate);
      room.leave(ws);
      log({ event: 'ws_disconnect', ...base, code, connected_ms: Date.now() - connectedAt });
      releaseIfIdle(board.id, room);
    });

    void room.join(ws);
    log({ event: 'ws_connect', ...base, peers: room.sockets.size });
  }

  /** Holds one of the IP's concurrent-socket slots on this instance until `socket` closes. */
  function claimLocalSlot(ip: string, socket: Duplex): boolean {
    const held = socketsPerIp.get(ip) ?? 0;
    if (held >= maxSocketsPerIp) return false;
    socketsPerIp.set(ip, held + 1);
    socket.once('close', () => {
      const left = (socketsPerIp.get(ip) ?? 1) - 1;
      if (left > 0) socketsPerIp.set(ip, left);
      else socketsPerIp.delete(ip);
    });
    return true;
  }

  /** Holds one of the IP's slots across all instances until `socket` closes. */
  async function claimSharedSlot(ip: string, socket: Duplex): Promise<boolean> {
    if (!socketSlots) return true;
    const release = await socketSlots.claim(ip);
    if (!release) return false;
    // The socket may have closed while the claim was in flight.
    if (socket.destroyed) release();
    else socket.once('close', release);
    return true;
  }

  /**
   * Every admission check but the cross-instance socket cap, which `upgrade` claims
   * while the room subscribes (#106).
   */
  async function admit(
    req: IncomingMessage,
    socket: Duplex,
  ): Promise<{ board: BoardRef; ip: string } | null> {
    // First, so an upgrade from another site spends none of the visitor's limits (#149).
    const refusal = refuseOrigin(req.headers, originPolicy, trustProxy);
    if (refusal) {
      log({ event: 'ws_origin_refused', instance: instanceId, ...refusal });
      rejectUpgrade(socket, 403, 'Forbidden');
      return null;
    }
    const slug = parseSyncSlug(req.url);
    if (!slug) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return null;
    }
    const ip = rateLimitKey(clientIp(req, trustProxy));
    if (!claimLocalSlot(ip, socket)) return refuseConcurrent(socket, 'instance');
    let allowed: boolean;
    try {
      allowed = await connectionLimiter.hit(ip);
    } catch (error) {
      log({ event: 'rate_limit_error', instance: instanceId, ...errorSummary(error) });
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return null;
    }
    if (!allowed) {
      log({ event: 'ws_connection_rate_limited', instance: instanceId });
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return null;
    }
    let board: BoardRef | undefined;
    try {
      board = await store.findBoard(slug);
    } catch (error) {
      log({ event: 'board_lookup_fail', instance: instanceId, ...errorSummary(error) });
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return null;
    }
    if (!board) {
      rejectUpgrade(socket, 404, 'Not Found');
      return null;
    }
    return { board, ip };
  }

  function refuseConcurrent(socket: Duplex, scope: 'instance' | 'all_instances'): null {
    log({ event: 'ws_concurrent_limited', instance: instanceId, scope });
    rejectUpgrade(socket, 429, 'Too Many Requests');
    return null;
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    // Node drops its own error listener before emitting 'upgrade', and ws adds one only
    // in handleUpgrade. Without this, a client reset while we await crashes the process.
    const onSocketError = (error: Error) =>
      log({ event: 'upgrade_socket_error', instance: instanceId, ...errorSummary(error) });
    socket.on('error', onSocketError);
    const admitted = await admit(req, socket);
    if (!admitted || socket.destroyed) return;
    const { board, ip } = admitted;
    const room = acquire(board);
    let counted = true;
    /** Gives back this upgrade's hold on the room, exactly once. */
    const abort = () => {
      if (!counted) return;
      counted = false;
      room.pending -= 1;
      releaseIfIdle(board.id, room);
    };
    // Never refuses the upgrade: a room whose bus subscribe failed serves its own
    // sockets while it retries in the background (#106). It rejects only if logging
    // throws; then every upgrade waiting on it fails, and the next starts a new room.
    const subscribed = room.subscription.catch((error: unknown) => {
      if (rooms.get(board.id) === room) {
        rooms.delete(board.id);
        void room.close();
      }
      throw error;
    });
    try {
      // The cross-instance claim comes after every other check, so upgrades refused by
      // them cost no Redis claim and release. It runs alongside the subscribe, so on a
      // cold instance their waits for Redis overlap instead of adding up (#106).
      const [claimed] = await Promise.all([claimSharedSlot(ip, socket), subscribed]);
      if (!claimed) {
        abort();
        refuseConcurrent(socket, 'all_instances');
        return;
      }
      if (socket.destroyed) {
        abort();
        return;
      }
      // ADR-003: subscribed (and peers answered, #36) first, then load, so no update
      // falls between the two. A room that fell back reloads once it subscribes (#106).
      room.ready().catch(() => undefined);
      socket.once('close', abort);
      socket.off('error', onSocketError);
      wss.handleUpgrade(req, socket, head, (ws) => {
        socket.off('close', abort);
        counted = false;
        room.pending -= 1;
        onConnection(ws, board, room);
      });
    } catch (error) {
      abort();
      throw error;
    }
  }

  return {
    instanceId,
    handleUpgrade(req, socket, head) {
      if (!isSyncPath(req.url)) return false;
      upgrade(req, socket, head).catch((error: unknown) => {
        log({ event: 'upgrade_fail', instance: instanceId, ...errorSummary(error) });
        socket.destroy();
      });
      return true;
    },
    async close() {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      const open = [...rooms.values()];
      rooms.clear();
      await Promise.allSettled(open.map((room) => room.drained()));
      await Promise.allSettled(open.map((room) => room.close()));
    },
  };
}

function toBytes(raw: RawData): Uint8Array {
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
}
