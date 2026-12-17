import { errorSummary } from '../log';
import {
  applyValidatedUpdate,
  HEARTBEAT_FRAME,
  MAX_SNAPSHOT_BYTES,
  parsePresenceState,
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
import { AwarenessCoalescer, encodeAwarenessChunks } from './awareness-coalescer';
import type { Bus, BusMessage } from './bus';
import { BusLink, type BusRetry } from './bus-link';
import {
  BoardPeers,
  decodeControlFrame,
  HELLO_FRAME,
  MissedUpdates,
  RELOAD_FRAME,
  welcomeFrame,
} from './peers';
import {
  awarenessFrame,
  decodeFrame,
  decodeAwarenessUpdate,
  encodeAwarenessEntries,
  syncStep1Frame,
  syncStep2Frame,
  updateFrame,
} from './protocol';
import type { BoardState } from '../db/repository';
import { SocketOutbox } from './outbox';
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
  /** ...or once they add up to this many bytes. */
  compactAfterBytes: number;
  /** Minimum time between two loads of the doc, so rejected updates can't hammer the store. */
  reloadIntervalMs: number;
  /** Keeps the function alive for background work, e.g. Vercel's `waitUntil`. */
  waitUntil: (promise: Promise<unknown>) => void;
  /** How long a new room waits for other instances to answer its hello before loading (#36). */
  peerReplyTimeoutMs: number;
  /** While no other instance serves the board, PUBLISH at most one frame this often (#36). */
  aloneProbeMs: number;
  /** At most one presence PUBLISH per board this often (ADR-003, #52). */
  awarenessPublishMs: number;
  /** After a failed recovery from the store (#90), try again this much later. */
  recoverRetryMs: number;
  /** A catch-up update larger than this goes out as a reload frame instead (#92). */
  maxCatchUpBytes: number;
  /** Backoff for retrying a failed bus subscription in the background (#106). */
  busRetry: BusRetry;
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
  /**
   * Settles once the room may serve sockets: subscribed to the board's channel and
   * heard back from the other instances serving it, or fallen back to local delivery
   * because the subscribe failed (#106).
   */
  readonly subscription: Promise<void>;

  private readonly ctx: RoomContext;
  private readonly channel: string;
  private readonly awareness = new Awareness(new Y.Doc());
  private readonly peers: BoardPeers;
  private readonly link: BusLink;
  private readonly unsent = new MissedUpdates();
  private readonly presenceOut: AwarenessCoalescer;
  private catchUpQueued = false;
  /** When a catch-up last reached no peer; the next waits `aloneProbeMs` from then. */
  private catchUpMissedAt = Number.NEGATIVE_INFINITY;
  private catchUpRetry: ReturnType<typeof setTimeout> | undefined;
  /** A recovery from the store waits in the queue and hasn't started yet (#90). */
  private recoverQueued = false;
  private recoverRetry: ReturnType<typeof setTimeout> | undefined;
  /** Awareness client ids each socket has announced, removed when it leaves. */
  private readonly controlled = new Map<WebSocket, Set<number>>();
  private readonly resyncs = new WeakMap<WebSocket, number>();
  private readonly outbox: SocketOutbox;
  private doc: Y.Doc | null = null;
  private loading: Promise<Y.Doc> | null = null;
  /** Bus updates that arrived while the doc was loading. */
  private backlog: Uint8Array[] = [];
  /** Upper bound on the encoded size of the doc, for the board size limit. */
  private stateBytes = 0;
  private sinceSnapshot = 0;
  private sinceSnapshotBytes = 0;
  private lastLoadAt = Number.NEGATIVE_INFINITY;
  /** Which socket announced each awareness client id, so no other socket can claim it. */
  private readonly owners = new Map<number, WebSocket>();
  private compacting = false;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(ctx: RoomContext) {
    this.ctx = ctx;
    this.outbox = new SocketOutbox(ctx.maxBufferedBytes);
    this.channel = boardChannel(ctx.board.id);
    this.awareness.setLocalState(null);
    this.awareness.on('update', this.onAwarenessUpdate);
    this.peers = new BoardPeers(ctx.aloneProbeMs, (alone, receivers) => {
      this.log({ event: 'bus_alone', alone, receivers });
      if (!alone) this.catchUpPeers();
    });
    this.presenceOut = new AwarenessCoalescer(ctx.awarenessPublishMs, (clients) =>
      this.publishPresence(clients),
    );
    this.link = new BusLink({
      bus: ctx.bus,
      channel: this.channel,
      onMessage: (message) => this.onBusMessage(message),
      onResubscribed: () => this.onResubscribed(),
      onRestored: () => this.onRestored(),
      retry: ctx.busRetry,
      log: (event) => this.log(event),
    });
    this.subscription = this.subscribe();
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
    const clients = [...(this.controlled.get(ws) ?? [])];
    if (clients.length > 0) removeAwarenessStates(this.awareness, clients, DISCONNECT);
    for (const id of clients) if (this.owners.get(id) === ws) this.owners.delete(id);
    this.controlled.delete(ws);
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
        this.queue = this.queue
          .then(() => this.handleUpdate(ws, frame.update, receivedAt))
          .catch((error: unknown) => {
            // Keep the queue alive (and the room releasable) whatever went wrong.
            this.log({ event: 'update_fail', ...errorSummary(error) });
            ws.close(SyncCloseCode.persistFailed, 'update failed');
          });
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
    // Departures still waiting for their coalesced PUBLISH reach the other instances.
    this.presenceOut.flush();
    this.presenceOut.close();
    this.closed = true;
    this.peers.close();
    clearTimeout(this.catchUpRetry);
    this.catchUpRetry = undefined;
    clearTimeout(this.recoverRetry);
    this.recoverRetry = undefined;
    this.awareness.off('update', this.onAwarenessUpdate);
    this.awareness.destroy();
    this.awareness.doc.destroy();
    this.doc?.destroy();
    this.doc = null;
    await this.subscription.catch(() => undefined);
    await this.link.close();
  }

  /**
   * Subscribes, then announces this instance to the others serving the board and
   * waits for their replies. Loading only after that means a lone instance that
   * skipped publishing an update had already stored it (#36). If the subscribe
   * fails, the room serves its own sockets without announcing itself, and the link
   * retries in the background (#106).
   */
  private async subscribe(): Promise<void> {
    if (!(await this.link.start())) return;
    try {
      await this.peers.announce(() => this.busPublish(HELLO_FRAME), this.ctx.peerReplyTimeoutMs);
    } catch (error) {
      // Without an answer, the room keeps assuming peers and publishes everything.
      this.log({ event: 'bus_publish_fail', ...errorSummary(error) });
    }
  }

  /**
   * A retry subscribed the board after the room ran on local delivery (#106). Peers
   * missed everything this room published meanwhile and it missed theirs, as after a
   * lost subscription (#90), so it recovers the same way. It also publishes its local
   * presence, which peers otherwise only see at the sockets' next renewal: a hello
   * brings back theirs, not this room's.
   */
  private onRestored(): void {
    if (this.closed) return;
    this.recoverBus();
    const presence = this.localPresence();
    if (presence) this.publishNow(awarenessFrame(presence));
  }

  /**
   * The bus subscribed to the board again after losing its subscription (#90), so
   * frames other instances published in between never arrived. Every doc update was
   * stored before it was published (ADR-003 point 3), so the store has them; presence
   * comes back through a new hello, which every peer answers with its own.
   */
  private onResubscribed(): void {
    if (this.closed) return;
    this.log({ event: 'bus_resubscribed' });
    this.recoverBus();
  }

  /** Asks the peers to announce themselves again and reloads the board from the store. */
  private recoverBus(): void {
    this.publishNow(HELLO_FRAME);
    clearTimeout(this.recoverRetry);
    this.recoverRetry = undefined;
    this.recoverFromStore();
  }

  /**
   * Queues a reload of the board from the store into the live doc. At most one waits
   * in the queue: a later resubscribe while it waits is covered by it, one while it
   * runs queues another, since that run's load may have read the store too early.
   */
  private recoverFromStore(): void {
    if (this.closed || this.recoverQueued) return;
    this.recoverQueued = true;
    this.queue = this.queue
      .then(() => {
        this.recoverQueued = false;
        return this.recover();
      })
      // Keep the queue alive for the updates behind it.
      .catch((error: unknown) => this.log({ event: 'bus_resync_fail', ...errorSummary(error) }));
  }

  private async recover(): Promise<void> {
    // A load in flight may have read the store before the frames went missing.
    const doc = this.doc ?? (await this.loading?.catch(() => null)) ?? null;
    // Without a doc there's nothing to correct: the next load reads the store anyway.
    // The room closes only once its queue, this included, has drained.
    if (!doc) return;
    let state: BoardState;
    try {
      await this.spaceLoads();
      state = await this.ctx.store.load(this.ctx.board.id);
      this.logCorrupt(state.corrupt);
    } catch (error) {
      this.log({ event: 'bus_resync_fail', ...errorSummary(error) });
      if (this.closed) return;
      // The sockets keep their doc sync; only what was missed waits for the retry.
      this.recoverRetry = setTimeout(() => {
        this.recoverRetry = undefined;
        this.recoverFromStore();
      }, this.ctx.recoverRetryMs);
      return;
    }
    // A reload since then read the store after the gap, or a coming one will.
    if (this.doc !== doc) return;
    const effective = this.applyRemote(doc, state.update);
    this.log({ event: 'bus_resync', bytes: effective?.byteLength ?? 0 });
    if (effective) this.broadcast(updateFrame(effective));
  }

  /** Waits until `reloadIntervalMs` has passed since the last load, then marks a new one. */
  private async spaceLoads(): Promise<number> {
    const wait = this.lastLoadAt + this.ctx.reloadIntervalMs - performance.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastLoadAt = performance.now();
    return this.lastLoadAt;
  }

  private async load(): Promise<Y.Doc> {
    this.backlog = [];
    try {
      // Reloads after rejected updates are spaced out and shared by everyone waiting.
      const started = await this.spaceLoads();
      const state = await this.ctx.store.load(this.ctx.board.id);
      this.logCorrupt(state.corrupt);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state.update, FROM_BUS);
      for (const update of this.backlog) Y.applyUpdate(doc, update, FROM_BUS);
      this.stateBytes = this.backlog.reduce(
        (sum, u) => sum + u.byteLength,
        state.update.byteLength,
      );
      this.sinceSnapshot = state.tail + this.backlog.length;
      this.sinceSnapshotBytes = this.stateBytes - state.update.byteLength + state.tailBytes;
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
      this.log({ event: 'board_load_fail', ...errorSummary(error) });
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
    // Each answer encodes and sends up to the whole board: one at a time per socket, and
    // only a few a minute (#24).
    if (!this.outbox.beginStep1(ws)) {
      this.log({ event: 'ws_rate_limited', reason: 'sync_step1' });
      ws.close(SyncCloseCode.rateLimited, 'rate limited');
      return;
    }
    const doc = await this.ready().catch(() => null);
    let diff: Uint8Array | null = null;
    try {
      if (doc) diff = Y.encodeStateAsUpdate(doc, stateVector);
    } catch {
      ws.close(SyncCloseCode.invalidMessage, 'invalid state vector');
    }
    if (!diff) {
      this.outbox.abandonStep1(ws);
      return;
    }
    const frame = syncStep2Frame(diff);
    if (ws.readyState !== ws.OPEN) return this.outbox.abandonStep1(ws);
    if (!this.outbox.sendStep2(ws, frame.byteLength)) return this.dropSlow(ws);
    ws.send(frame, { binary: true });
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
      this.log({ event: 'persist_fail', ...errorSummary(error) });
      this.invalidate();
      ws.close(SyncCloseCode.persistFailed, 'persist failed');
      return;
    }
    const frame = updateFrame(effective);
    const missed = () => this.unsent.note(effective);
    if (!this.publish(frame, missed)) missed();
    this.broadcast(frame, ws);
    this.log({
      event: 'doc_update',
      bytes: effective.byteLength,
      sync_latency_ms: Math.round((performance.now() - receivedAt) * 10) / 10,
    });
    this.countUpdate(effective.byteLength);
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

  private countUpdate(bytes: number): void {
    this.sinceSnapshot += 1;
    this.sinceSnapshotBytes += bytes;
    const due =
      this.sinceSnapshot >= this.ctx.compactAfter ||
      this.sinceSnapshotBytes >= this.ctx.compactAfterBytes;
    if (!due || this.compacting) return;
    this.compacting = true;
    const started = performance.now();
    const bytesAtStart = this.sinceSnapshotBytes;
    const run = this.ctx.store
      .compact(this.ctx.board.id)
      .then(({ rows, corrupt }) => {
        this.logCorrupt(corrupt);
        this.sinceSnapshot = Math.max(0, this.sinceSnapshot - rows);
        // Updates that arrived while compacting are still in the tail.
        this.sinceSnapshotBytes = Math.max(0, this.sinceSnapshotBytes - bytesAtStart);
        this.log({ event: 'compact', rows, compact_ms: Math.round(performance.now() - started) });
      })
      .catch((error: unknown) => this.log({ event: 'compact_fail', ...errorSummary(error) }))
      .finally(() => {
        this.compacting = false;
      });
    this.ctx.waitUntil(run);
  }

  private relayAwareness(ws: WebSocket, update: Uint8Array): void {
    const entries = decodeAwarenessUpdate(update);
    if (!entries) {
      ws.close(SyncCloseCode.invalidMessage, 'invalid awareness');
      return;
    }
    // Presence problems never cost a socket its doc sync: bad entries are dropped.
    const accepted = entries.filter(({ clientId, json }) => {
      const owner = this.owners.get(clientId);
      if (owner !== undefined && owner !== ws) {
        this.log({ event: 'awareness_rejected', reason: 'client-id-owned' });
        return false;
      }
      if (parsePresenceState(json) === undefined) {
        this.log({ event: 'awareness_rejected', reason: 'invalid-state' });
        return false;
      }
      return true;
    });
    if (accepted.length === 0) return;
    const relayed = accepted.length === entries.length ? update : encodeAwarenessEntries(accepted);
    try {
      applyAwarenessUpdate(this.awareness, relayed, ws);
    } catch {
      ws.close(SyncCloseCode.invalidMessage, 'invalid awareness');
      return;
    }
    this.broadcast(awarenessFrame(relayed), ws);
    this.presenceOut.add(accepted.map(({ clientId }) => clientId));
  }

  /** The coalesced presence PUBLISH: the current state of every client that changed. */
  private publishPresence(clients: number[]): void {
    for (const update of encodeAwarenessChunks(this.awareness, clients)) {
      this.publish(awarenessFrame(update));
    }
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
      for (const id of [...added, ...updated]) {
        owned.add(id);
        this.owners.set(id, origin as WebSocket);
      }
    }
    for (const id of removed) {
      const owner = this.owners.get(id);
      // A removal relayed from another instance doesn't end a local socket's ownership.
      if (!owner || (origin !== owner && origin !== DISCONNECT && origin !== 'timeout')) continue;
      this.owners.delete(id);
      this.controlled.get(owner)?.delete(id);
    }
    if (origin === DISCONNECT) {
      // Departed users vanish everywhere within one presence interval, not after the 30 s
      // timeout (AC-05).
      this.broadcast(awarenessFrame(encodeAwarenessUpdate(this.awareness, removed)));
      this.presenceOut.add(removed);
    }
  };

  private onBusMessage({ origin, data }: BusMessage): void {
    if (origin === this.ctx.instanceId) return;
    const control = decodeControlFrame(data);
    if (control?.type === 'hello') return this.welcome(origin);
    if (control?.type === 'reload') return this.onReload();
    if (control?.type === 'welcome') return this.onWelcome(control.to, control.awareness);
    const frame = decodeFrame(data);
    /** What local sockets get; null when the frame holds nothing new for them. */
    let relayed: Uint8Array | null = data;
    try {
      if (frame?.type === 'doc-update') relayed = this.applyFromBus(frame.update, data);
      else if (frame?.type === 'awareness') {
        applyAwarenessUpdate(this.awareness, frame.update, FROM_BUS);
      } else throw new Error('unknown frame');
    } catch (error) {
      // Anyone with Redis access can publish here; one bad frame must not crash the instance.
      this.log({ event: 'bus_frame_invalid', ...errorSummary(error) });
      return;
    }
    this.peers.seen();
    if (relayed) this.broadcast(relayed);
  }

  /**
   * Answers another instance's hello, with the presence of this instance's own
   * sockets: a lone instance hasn't been publishing it, and the newcomer has none.
   */
  private welcome(newcomer: string): void {
    this.peers.seen();
    this.publishNow(welcomeFrame(newcomer, this.localPresence()));
  }

  /** The presence states this instance's own sockets announced, or null if none. */
  private localPresence(): Uint8Array | null {
    const local = [...this.owners.keys()].filter((id) => this.awareness.getStates().has(id));
    return local.length > 0 ? encodeAwarenessUpdate(this.awareness, local) : null;
  }

  /**
   * Publishes the doc updates no other instance got, and this instance's local
   * presence, so a peer that loaded before them still converges (#36). Runs when the
   * instance stops being alone, and after any PUBLISH that reached a peer, or found a
   * peer arriving while it was in flight, while missed updates wait. Queued behind
   * in-flight updates, so only stored updates go out, and at most once in the queue at
   * a time. Peers drop what they already have.
   *
   * A catch-up over `maxCatchUpBytes` may be more than Redis accepts in one PUBLISH,
   * so peers get a reload frame instead and read the updates from the store (#92).
   *
   * A catch-up that reached no peer is retried no sooner than `aloneProbeMs` later, so
   * one that Redis keeps rejecting costs one attempt per interval instead of looping on
   * the PUBLISHes that do get through, its own presence included.
   */
  private catchUpPeers(): void {
    if (this.closed || this.catchUpQueued || this.catchUpRetry || this.peers.alone) return;
    const wait = this.catchUpMissedAt + this.ctx.aloneProbeMs - performance.now();
    if (wait > 0) {
      this.catchUpRetry = setTimeout(() => {
        this.catchUpRetry = undefined;
        this.catchUpPeers();
      }, wait);
      return;
    }
    this.catchUpQueued = true;
    this.queue = this.queue
      .then(async () => {
        // Load the doc only if there is something to send from it.
        const doc = this.unsent.pending ? await this.ready().catch(() => null) : null;
        this.catchUpQueued = false;
        const taken = doc && !this.closed ? this.unsent.take(doc) : null;
        // A catch-up that reaches no peer is itself missed and sent again later.
        if (taken) {
          const oversized = taken.update.byteLength > this.ctx.maxCatchUpBytes;
          if (oversized) this.log({ event: 'catch_up_reload', bytes: taken.update.byteLength });
          this.publishNow(oversized ? RELOAD_FRAME : updateFrame(taken.update), () => {
            taken.restore();
            this.catchUpMissedAt = performance.now();
            this.catchUpPeers();
          });
        }
        const presence = this.localPresence();
        if (presence) this.publishNow(awarenessFrame(presence));
      })
      // Keep the queue alive for the updates behind it.
      .catch((error: unknown) => {
        this.catchUpQueued = false;
        this.log({ event: 'catch_up_fail', ...errorSummary(error) });
      });
  }

  /**
   * Another instance had more to catch this one up on than fits in one PUBLISH (#92).
   * It stored all of it first, so reloading from the store gets it, as after a lost
   * bus subscription (#90).
   */
  private onReload(): void {
    this.peers.seen();
    this.log({ event: 'bus_reload' });
    this.recoverFromStore();
  }

  private onWelcome(to: string, presence: Uint8Array | null): void {
    if (to !== this.ctx.instanceId) return this.peers.seen();
    this.peers.welcomed();
    if (!presence) return;
    try {
      applyAwarenessUpdate(this.awareness, presence, FROM_BUS);
    } catch (error) {
      this.log({ event: 'bus_frame_invalid', ...errorSummary(error) });
      return;
    }
    this.broadcast(awarenessFrame(presence));
  }

  /**
   * Another instance validated and persisted this update before publishing it.
   * Returns the frame to relay to local sockets: only what was new to the live doc,
   * or null if nothing was, since a catch-up repeats updates (#36) and can be large.
   * Without a live doc there is nothing to compare with, so `frame` is relayed as is.
   */
  private applyFromBus(update: Uint8Array, frame: Uint8Array): Uint8Array | null {
    if (!this.doc) {
      if (this.loading) this.backlog.push(update);
      return frame;
    }
    const effective = this.applyRemote(this.doc, update);
    return effective && updateFrame(effective);
  }

  /**
   * Applies an update another instance stored, and returns the part that was new to
   * `doc` (null if none). Only that counts towards the compaction thresholds.
   */
  private applyRemote(doc: Y.Doc, update: Uint8Array): Uint8Array | null {
    const applied: Uint8Array[] = [];
    const capture = (effective: Uint8Array) => applied.push(effective);
    doc.on('update', capture);
    try {
      Y.applyUpdate(doc, update, FROM_BUS);
    } finally {
      doc.off('update', capture);
    }
    const [first] = applied;
    if (!first) return null;
    const effective = applied.length === 1 ? first : Y.mergeUpdates(applied);
    this.stateBytes += effective.byteLength;
    this.countUpdate(effective.byteLength);
    return effective;
  }

  /**
   * Publishes a frame for the other instances, unless none serves this board (#36).
   * Returns whether it was published.
   */
  private publish(frame: Uint8Array, missed?: () => void): boolean {
    if (this.peers.skip()) return false;
    this.publishNow(frame, missed);
    return true;
  }

  /**
   * Publishes a frame. `missed` runs if it reached no other instance: the PUBLISH
   * counted at most this instance (a peer's subscriber may have been down) or failed.
   */
  private publishNow(frame: Uint8Array, missed?: () => void): void {
    this.peers
      .publish(() => this.busPublish(frame))
      .then(
        (receivers) => {
          if (receivers <= 1) missed?.();
          // Someone listens again (e.g. Redis recovered), or the count was short but a
          // peer showed up while it was in flight (still not alone): send what they missed.
          if (this.unsent.pending) this.catchUpPeers();
        },
        (error: unknown) => {
          missed?.();
          this.log({ event: 'bus_publish_fail', ...errorSummary(error) });
        },
      );
  }

  private busPublish(data: Uint8Array): Promise<number> {
    return this.ctx.bus.publish(this.channel, { origin: this.ctx.instanceId, data });
  }

  private broadcast(frame: Uint8Array, except?: WebSocket): void {
    for (const peer of this.sockets) if (peer !== except) this.send(peer, frame);
  }

  private send(ws: WebSocket, frame: Uint8Array): void {
    if (ws.readyState !== ws.OPEN) return;
    // The cap leaves out a sync step 2 still in flight (`SocketOutbox`, #24).
    if (!this.outbox.send(ws, frame.byteLength)) return this.dropSlow(ws);
    ws.send(frame, { binary: true });
  }

  /** Don't let one slow receiver grow memory without bound; it re-syncs on reconnect. */
  private dropSlow(ws: WebSocket): void {
    this.log({ event: 'ws_slow_consumer', buffered: ws.bufferedAmount });
    ws.close(SyncCloseCode.slowConsumer, 'slow consumer');
  }

  /** Stored updates the store skipped because they don't parse (ADR-004). */
  private logCorrupt(seqs: number[]): void {
    for (const seq of seqs) this.log({ event: 'persist_corrupt', seq });
  }

  private log(event: Record<string, unknown>): void {
    this.ctx.log({ ...event, board: this.ctx.board.id, instance: this.ctx.instanceId });
  }
}

/**
 * Whether `update` builds on state `doc` doesn't have: it starts past what `doc` has
 * for some client (the sender skipped updates the server never got), or it deletes
 * content `doc` doesn't have. Null if the update can't be parsed.
 */
function hasClockGap(doc: Y.Doc, update: Uint8Array): boolean | null {
  try {
    const { structs, ds } = Y.decodeUpdate(update);
    const from = new Map<number, number>();
    /** Per client, the clock after the last struct the update itself carries. */
    const to = new Map<number, number>();
    for (const { id, length } of structs) {
      from.set(id.client, Math.min(from.get(id.client) ?? id.clock, id.clock));
      to.set(id.client, Math.max(to.get(id.client) ?? 0, id.clock + length));
    }
    for (const [client, clock] of from) {
      if (clock > Y.getState(doc.store, client)) return true;
    }
    // With no struct gap, the doc plus the update cover every clock up to `known`,
    // so an update may delete items it creates itself (e.g. a note created, then moved).
    for (const [client, deletes] of ds.clients) {
      const known = Math.max(Y.getState(doc.store, client), to.get(client) ?? 0);
      if (deletes.some(({ clock, len }) => clock + len > known)) return true;
    }
    return false;
  } catch {
    return null;
  }
}
