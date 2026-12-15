import {
  applyValidatedUpdate,
  MAX_SNAPSHOT_BYTES,
  SyncCloseCode,
  type DocUpdateError,
} from '@nook/shared';
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import type { WebSocket } from 'ws';
import * as Y from 'yjs';
import type { Bus, BusMessage, Unsubscribe } from './bus';
import {
  awarenessFrame,
  decodeFrame,
  HEARTBEAT_FRAME,
  syncStep1Frame,
  syncStep2Frame,
  updateFrame,
} from './protocol';
import type { BoardRef, BoardStore } from './store';

export type GatewayLog = (event: Record<string, unknown>) => void;

export interface RoomContext {
  board: BoardRef;
  store: BoardStore;
  bus: Bus;
  instanceId: string;
  log: GatewayLog;
  /** Unsent bytes a socket may queue before it is dropped as a slow consumer. */
  maxBufferedBytes: number;
  /** Compact once this many updates have piled up since the last snapshot (ADR-004). */
  compactAfter: number;
  /** Keeps the function alive for background work, e.g. Vercel's `waitUntil`. */
  waitUntil: (promise: Promise<unknown>) => void;
}

/** Re-syncs a socket may need for `missing-deps` before it is closed instead. */
export const MAX_RESYNCS = 3;

const FROM_BUS = Symbol('bus');
const DISCONNECT = Symbol('disconnect');

export const boardChannel = (boardId: string) => `board:${boardId}`;

/**
 * One board on one gateway instance: the sockets connected here, a cached live
 * Y.Doc (snapshot + tail, kept current with local and bus updates) and the
 * presence states of everyone on the board, on any instance.
 *
 * Inbound doc updates go through one queue per room: validate against the live doc,
 * append to Postgres (awaited: a persisted update is an acknowledged update), then
 * publish to the bus and broadcast to the other local sockets (ADR-003).
 */
export class Room {
  readonly sockets = new Set<WebSocket>();
  /** Upgrades in progress that will join this room. */
  pending = 0;
  readonly subscription: Promise<Unsubscribe>;

  private readonly ctx: RoomContext;
  private readonly channel: string;
  private readonly awareness = new Awareness(new Y.Doc());
  /** Awareness client ids each socket has announced, removed when it leaves. */
  private readonly controlled = new Map<WebSocket, Set<number>>();
  private readonly resyncs = new WeakMap<WebSocket, number>();
  private doc: Y.Doc | null = null;
  private loading: Promise<Y.Doc> | null = null;
  /** Bus updates that arrived while the doc was loading. */
  private backlog: Uint8Array[] = [];
  /** Upper bound on the encoded size of the doc, for the board size limit. */
  private stateBytes = 0;
  private sinceSnapshot = 0;
  private compacting = false;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(ctx: RoomContext) {
    this.ctx = ctx;
    this.channel = boardChannel(ctx.board.id);
    this.awareness.setLocalState(null);
    this.awareness.on('update', this.onAwarenessUpdate);
    this.subscription = ctx.bus.subscribe(this.channel, (message) => this.onBusMessage(message));
  }

  get idle(): boolean {
    return this.sockets.size === 0 && this.pending === 0;
  }

  /** Resolves once every queued update has been handled. */
  drained(): Promise<void> {
    return this.queue;
  }

  /** The live doc, loading it from the store first if needed. */
  ready(): Promise<Y.Doc> {
    if (this.doc) return Promise.resolve(this.doc);
    this.loading ??= this.load();
    return this.loading;
  }

  async join(ws: WebSocket): Promise<void> {
    this.sockets.add(ws);
    this.controlled.set(ws, new Set());
    const doc = await this.ready().catch(() => null);
    if (!doc || ws.readyState !== ws.OPEN) return;
    this.send(ws, syncStep1Frame(Y.encodeStateVector(doc)));
    this.sendAwareness(ws);
  }

  leave(ws: WebSocket): void {
    this.sockets.delete(ws);
    const clients = this.controlled.get(ws);
    this.controlled.delete(ws);
    if (clients?.size) removeAwarenessStates(this.awareness, [...clients], DISCONNECT);
  }

  receive(ws: WebSocket, data: Uint8Array): void {
    const frame = decodeFrame(data);
    switch (frame?.type) {
      case 'heartbeat':
        // ADR-003 point 7: answered here, never published.
        this.send(ws, HEARTBEAT_FRAME);
        return;
      case 'sync-step1':
        void this.answerSyncStep1(ws, frame.stateVector);
        return;
      case 'doc-update': {
        const receivedAt = performance.now();
        this.queue = this.queue.then(() => this.handleUpdate(ws, frame.update, receivedAt));
        return;
      }
      case 'awareness':
        this.relayAwareness(ws, frame.update);
        return;
      case 'query-awareness':
        this.sendAwareness(ws);
        return;
      default:
        ws.close(SyncCloseCode.invalidMessage, 'invalid message');
    }
  }

  /** Frees the doc and presence state and unsubscribes from the bus. */
  async close(): Promise<void> {
    this.closed = true;
    this.awareness.off('update', this.onAwarenessUpdate);
    this.awareness.destroy();
    this.awareness.doc.destroy();
    this.doc?.destroy();
    this.doc = null;
    await this.subscription.then((unsubscribe) => unsubscribe()).catch(() => undefined);
  }

  private async load(): Promise<Y.Doc> {
    const started = performance.now();
    this.backlog = [];
    try {
      const state = await this.ctx.store.load(this.ctx.board.id);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state.update, FROM_BUS);
      for (const update of this.backlog) Y.applyUpdate(doc, update, FROM_BUS);
      this.stateBytes = this.backlog.reduce(
        (sum, u) => sum + u.byteLength,
        state.update.byteLength,
      );
      this.sinceSnapshot = state.tail + this.backlog.length;
      this.backlog = [];
      if (this.closed) {
        doc.destroy();
        throw new Error('room closed while loading');
      }
      this.doc = doc;
      this.log({
        event: 'board_load',
        board_load_ms: Math.round(performance.now() - started),
        bytes: state.update.byteLength,
        tail: state.tail,
      });
      return doc;
    } catch (error) {
      this.log({ event: 'board_load_fail', error: String(error) });
      for (const ws of this.sockets) ws.close(SyncCloseCode.loadFailed, 'load failed');
      throw error;
    } finally {
      this.loading = null;
    }
  }

  /** Drops the live doc (it may hold a rejected update) and reloads it from the store. */
  private invalidate(): void {
    this.doc?.destroy();
    this.doc = null;
    this.ready().catch(() => undefined);
  }

  private async answerSyncStep1(ws: WebSocket, stateVector: Uint8Array): Promise<void> {
    const doc = await this.ready().catch(() => null);
    if (!doc) return;
    let diff: Uint8Array;
    try {
      diff = Y.encodeStateAsUpdate(doc, stateVector);
    } catch {
      ws.close(SyncCloseCode.invalidMessage, 'invalid state vector');
      return;
    }
    this.send(ws, syncStep2Frame(diff));
  }

  private async handleUpdate(ws: WebSocket, update: Uint8Array, receivedAt: number) {
    const doc = await this.ready().catch(() => null);
    if (!doc) return;
    const gap = hasClockGap(doc, update);
    if (gap === null) return this.reject(ws, 'malformed');
    // Cheap pre-check: the client skipped updates we never got. Re-sync without touching the doc.
    if (gap) return this.resync(ws, doc);

    const applied: Uint8Array[] = [];
    const capture = (effective: Uint8Array, origin: unknown) => {
      if (origin === ws) applied.push(effective);
    };
    doc.on('update', capture);
    const result = applyValidatedUpdate(doc, update, { stateBytes: this.stateBytes, origin: ws });
    doc.off('update', capture);
    if (!result.ok) {
      this.invalidate();
      if (result.reason !== 'missing-deps') return this.reject(ws, result.reason);
      return this.resync(ws, await this.ready().catch(() => null));
    }
    // Nothing new, e.g. a re-sent update after a reconnect: nothing to store or relay.
    const [effective] = applied;
    if (!effective) return;

    this.stateBytes += effective.byteLength;
    if (this.stateBytes > MAX_SNAPSHOT_BYTES)
      this.stateBytes = Y.encodeStateAsUpdate(doc).byteLength;
    try {
      await this.ctx.store.append(this.ctx.board.id, effective, this.ctx.instanceId);
    } catch (error) {
      this.log({ event: 'persist_fail', error: String(error) });
      this.invalidate();
      ws.close(SyncCloseCode.persistFailed, 'persist failed');
      return;
    }
    const frame = updateFrame(effective);
    this.publish(frame);
    this.broadcast(frame, ws);
    this.log({
      event: 'doc_update',
      bytes: effective.byteLength,
      sync_latency_ms: Math.round((performance.now() - receivedAt) * 10) / 10,
    });
    this.countUpdate();
  }

  private reject(ws: WebSocket, reason: DocUpdateError): void {
    this.log({ event: 'update_rejected', reason });
    ws.close(SyncCloseCode.updateRejected, reason);
  }

  /** Asks the client for everything the server lacks, instead of closing (missing-deps). */
  private resync(ws: WebSocket, doc: Y.Doc | null): void {
    if (!doc) return;
    const count = (this.resyncs.get(ws) ?? 0) + 1;
    this.resyncs.set(ws, count);
    if (count > MAX_RESYNCS) return this.reject(ws, 'missing-deps');
    this.log({ event: 'update_resync', count });
    this.send(ws, syncStep1Frame(Y.encodeStateVector(doc)));
  }

  private countUpdate(): void {
    this.sinceSnapshot += 1;
    if (this.sinceSnapshot < this.ctx.compactAfter || this.compacting) return;
    this.compacting = true;
    const started = performance.now();
    const run = this.ctx.store
      .compact(this.ctx.board.id)
      .then((rows) => {
        this.sinceSnapshot = Math.max(0, this.sinceSnapshot - rows);
        this.log({ event: 'compact', rows, compact_ms: Math.round(performance.now() - started) });
      })
      .catch((error: unknown) => this.log({ event: 'compact_fail', error: String(error) }))
      .finally(() => {
        this.compacting = false;
      });
    this.ctx.waitUntil(run);
  }

  private relayAwareness(ws: WebSocket, update: Uint8Array): void {
    try {
      applyAwarenessUpdate(this.awareness, update, ws);
    } catch {
      ws.close(SyncCloseCode.invalidMessage, 'invalid awareness');
      return;
    }
    const frame = awarenessFrame(update);
    this.broadcast(frame, ws);
    this.publish(frame);
  }

  private sendAwareness(ws: WebSocket): void {
    const clients = [...this.awareness.getStates().keys()];
    if (clients.length > 0) {
      this.send(ws, awarenessFrame(encodeAwarenessUpdate(this.awareness, clients)));
    }
  }

  private readonly onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    const owned = this.controlled.get(origin as WebSocket);
    if (owned) {
      for (const id of [...added, ...updated]) owned.add(id);
      for (const id of removed) owned.delete(id);
    }
    if (origin === DISCONNECT) {
      // Departed users vanish everywhere at once, not after the 30 s timeout (AC-05).
      const frame = awarenessFrame(encodeAwarenessUpdate(this.awareness, removed));
      this.broadcast(frame);
      this.publish(frame);
    }
  };

  private onBusMessage({ origin, data }: BusMessage): void {
    if (origin === this.ctx.instanceId) return;
    const frame = decodeFrame(data);
    try {
      if (frame?.type === 'doc-update') this.applyFromBus(frame.update);
      else if (frame?.type === 'awareness') {
        applyAwarenessUpdate(this.awareness, frame.update, FROM_BUS);
      } else throw new Error('unknown frame');
    } catch (error) {
      // Anyone with Redis access can publish here; one bad frame must not crash the instance.
      this.log({ event: 'bus_frame_invalid', error: String(error) });
      return;
    }
    this.broadcast(data);
  }

  /** Another instance validated and persisted this update before publishing it. */
  private applyFromBus(update: Uint8Array): void {
    if (this.doc) {
      Y.applyUpdate(this.doc, update, FROM_BUS);
      this.stateBytes += update.byteLength;
      this.countUpdate();
    } else if (this.loading) {
      this.backlog.push(update);
    }
  }

  private publish(frame: Uint8Array): void {
    this.ctx.bus
      .publish(this.channel, { origin: this.ctx.instanceId, data: frame })
      .catch((error: unknown) => this.log({ event: 'bus_publish_fail', error: String(error) }));
  }

  private broadcast(frame: Uint8Array, except?: WebSocket): void {
    for (const peer of this.sockets) if (peer !== except) this.send(peer, frame);
  }

  private send(ws: WebSocket, frame: Uint8Array): void {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount + frame.byteLength > this.ctx.maxBufferedBytes) {
      // Don't let one slow receiver grow memory without bound; it re-syncs on reconnect.
      this.log({ event: 'ws_slow_consumer', buffered: ws.bufferedAmount });
      ws.close(SyncCloseCode.slowConsumer, 'slow consumer');
      return;
    }
    ws.send(frame, { binary: true });
  }

  private log(event: Record<string, unknown>): void {
    this.ctx.log({ ...event, board: this.ctx.board.id, instance: this.ctx.instanceId });
  }
}

/**
 * Whether `update` starts past what `doc` has for some client, i.e. the sender
 * skipped updates the server never got. Null if the update can't be parsed.
 */
function hasClockGap(doc: Y.Doc, update: Uint8Array): boolean | null {
  try {
    const { from } = Y.parseUpdateMeta(update);
    for (const [client, clock] of from) {
      if (clock > Y.getState(doc.store, client)) return true;
    }
    return false;
  } catch {
    return null;
  }
}
