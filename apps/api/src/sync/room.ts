import { errorSummary } from '../log';
import {
  applyValidatedUpdate,
  HEARTBEAT_FRAME,
  MAX_MESSAGE_BYTES,
  MAX_SNAPSHOT_BYTES,
  SyncCloseCode,
  type DocUpdateError,
} from '@nook/shared';
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
  outdatedTimeout,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import type { WebSocket } from 'ws';
import * as Y from 'yjs';
import { BEHIND_CHECK_MS, BehindSockets } from './behind';
import { AwarenessCoalescer, encodeAwarenessChunks } from './awareness-coalescer';
import type { Bus, BusMessage } from './bus';
import { BusLink, type BusRetry } from './bus-link';
import {
  BoardPeers,
  decodeControlFrame,
  HELLO_FRAME,
  HelloReplies,
  instanceIdSchema,
  MissedUpdates,
  RELOAD_FRAME,
  welcomeFrame,
} from './peers';
import {
  awarenessFrame,
  decodeFrame,
  decodeAwarenessUpdate,
  encodeAwarenessEntries,
  type AwarenessEntry,
  syncStep1Frame,
  updateFrame,
} from './protocol';
import { CorruptSnapshotError } from '../db/merge';
import type { BoardState } from '../db/repository';
import { UpdateInbox } from './inbox';
import { SocketOutbox } from './outbox';
import { catchUpFrames, reloadFrames, syncStep2Frames } from './step2';
import { PresenceOwners, type PresenceSource } from './presence-owners';
import type { BoardRef, BoardStore } from './store';

export type GatewayLog = (event: Record<string, unknown>) => void;

export interface RoomContext {
  board: BoardRef;
  store: BoardStore;
  bus: Bus;
  instanceId: string;
  log: GatewayLog;
  /** Unsent bytes a socket may queue before it falls behind (#175) or, unsynced, is dropped. */
  maxBufferedBytes: number;
  /** A socket behind whose queue doesn't shrink for this long is closed (#175). */
  behindStallMs: number;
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
  /** At most one welcome to each newcomer instance this often (#98). */
  welcomeIntervalMs: number;
}

/** Re-syncs a socket may need for `missing-deps` before it is closed instead. */
export const MAX_RESYNCS = 3;

const FROM_BUS = Symbol('bus');
const DISCONNECT = Symbol('disconnect');

export const boardChannel = (boardId: string) => `board:${boardId}`;

/**
 * The most presence one PUBLISH of this instance's own states carries (a welcome, a
 * catch-up), so the frame with its headers stays within what a client may send (#98).
 */
const PRESENCE_CHUNK_BYTES = MAX_MESSAGE_BYTES - 128;

/** A doc update a socket sent, waiting in the room's inbox. */
interface Inbound {
  ws: WebSocket;
  update: Uint8Array;
  receivedAt: number;
}

/** An inbound update the live doc took: the part that was new to it. */
interface Accepted {
  ws: WebSocket;
  effective: Uint8Array;
  receivedAt: number;
}

/**
 * One board on one gateway instance: the sockets connected here, a cached live
 * Y.Doc (snapshot + tail, kept current with local and bus updates) and the
 * presence states of everyone on the board, on any instance.
 *
 * Inbound doc updates go through one queue per room: validate against the live doc,
 * append to Postgres (awaited: a persisted update is an acknowledged update), then
 * publish to the bus and broadcast to the other local sockets (ADR-003). Updates that
 * arrive while an append is in flight are stored together by the next one (#141), so
 * a board's latency doesn't grow with its update rate once that outpaces Postgres.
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
  /** Which socket or instance owns each awareness client id (#98). */
  private readonly presence = new PresenceOwners<WebSocket>(outdatedTimeout);
  private readonly replies: HelloReplies;
  private readonly resyncs = new WeakMap<WebSocket, number>();
  private readonly outbox: SocketOutbox;
  /** Sockets that fell behind, sent nothing until they drain (#175). */
  private readonly behind: BehindSockets<WebSocket>;
  /** Checks the behind sockets' queues, while there are any. */
  private behindCheck: ReturnType<typeof setInterval> | undefined;
  private doc: Y.Doc | null = null;
  private loading: Promise<Y.Doc> | null = null;
  /** Bus updates that arrived while the doc was loading. */
  private backlog: Uint8Array[] = [];
  /** Upper bound on the encoded size of the doc, for the board size limit. */
  private stateBytes = 0;
  private sinceSnapshot = 0;
  private sinceSnapshotBytes = 0;
  private lastLoadAt = Number.NEGATIVE_INFINITY;
  private compacting = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly inbox = new UpdateInbox<Inbound>();
  private closed = false;

  constructor(ctx: RoomContext) {
    this.ctx = ctx;
    this.outbox = new SocketOutbox(ctx.maxBufferedBytes);
    this.behind = new BehindSockets(ctx.behindStallMs);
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
    this.replies = new HelloReplies(ctx.welcomeIntervalMs, (to) => this.sendWelcome(to));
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

  /**
   * Resolves once every queued update has been handled, including work queued while
   * waiting (#141).
   */
  async drained(): Promise<void> {
    for (let queue = this.queue; ; queue = this.queue) {
      await queue;
      if (queue === this.queue) return;
    }
  }

  /** The live doc, loading it from the store first if needed. */
  ready(): Promise<Y.Doc> {
    if (this.doc) return Promise.resolve(this.doc);
    this.loading ??= this.load();
    return this.loading;
  }

  async join(ws: WebSocket): Promise<void> {
    this.sockets.add(ws);
    const doc = await this.ready().catch(() => null);
    if (!doc || ws.readyState !== ws.OPEN) return;
    // The gateway doesn't wait for this (#221).
    try {
      this.send(ws, syncStep1Frame(Y.encodeStateVector(doc)));
      this.sendAwareness(ws);
    } catch (error) {
      this.failSocket(ws, error);
    }
  }

  /**
   * Removes the presence the socket owned, and nothing else. A client id someone else
   * claimed meanwhile (the same client, reconnected) passes to them instead (#98).
   */
  leave(ws: WebSocket): void {
    this.sockets.delete(ws);
    this.behind.forget(ws);
    this.stopBehindCheckIfIdle();
    const gone = this.presence
      .ownedBy(ws)
      .filter((id) => !this.handOver(id, (this.awareness.meta.get(id)?.clock ?? 0) + 1));
    if (gone.length > 0) removeAwarenessStates(this.awareness, gone, DISCONNECT);
  }

  receive(ws: WebSocket, data: Uint8Array): void {
    const frame = decodeFrame(data);
    switch (frame?.type) {
      case 'heartbeat':
        // ADR-003 point 7: answered here, never published.
        this.send(ws, HEARTBEAT_FRAME);
        return;
      case 'sync-step1':
        this.answerSyncStep1(ws, frame.stateVector).catch((error: unknown) =>
          this.failSocket(ws, error),
        );
        return;
      case 'doc-update':
        if (this.inbox.push({ ws, update: frame.update, receivedAt: performance.now() })) {
          this.queueInbox();
        }
        return;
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
    this.replies.close();
    this.closed = true;
    this.peers.close();
    clearTimeout(this.catchUpRetry);
    this.catchUpRetry = undefined;
    clearTimeout(this.recoverRetry);
    this.recoverRetry = undefined;
    clearInterval(this.behindCheck);
    this.behindCheck = undefined;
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
    this.publishLocalPresence();
  }

  /**
   * The bus subscribed to the board again after losing its subscription (#90), so
   * frames other instances published in between never arrived. Every doc update was
   * stored before it was published (ADR-003 point 3), so the store has them; presence
   * comes back through a new hello, which every peer answers with its own.
   */
  private onResubscribed(): void {
    if (this.closed) return;
    // Runs in the bus's own promise chain, which has no catch (#221).
    this.logSafely({ event: 'bus_resubscribed' });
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
      // Keep the queue alive for the updates behind it. The sockets may have missed what
      // the reload brought, so they re-sync (#221).
      .catch((error: unknown) => {
        this.resyncSockets();
        this.logSafely({ event: 'bus_resync_fail', ...errorSummary(error) });
      });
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
      this.loaded(state);
    } catch (error) {
      // The sockets keep their doc sync; only what was missed waits for the retry. It is
      // set before logging, so a log sink that throws can't cancel it (#221).
      if (!this.closed) {
        this.recoverRetry = setTimeout(() => {
          this.recoverRetry = undefined;
          this.recoverFromStore();
        }, this.ctx.recoverRetryMs);
      }
      this.logUnrecoverable(error);
      this.logSafely({ event: 'bus_resync_fail', ...errorSummary(error) });
      return;
    }
    // A reload since then read the store after the gap, or a coming one will.
    if (this.doc !== doc) return;
    const effective = this.applyRemote(doc, state.update);
    if (effective) this.broadcast(updateFrame(effective));
    this.logSafely({ event: 'bus_resync', bytes: effective?.byteLength ?? 0 });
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
      this.loaded(state);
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
      this.logUnrecoverable(error);
      this.log({ event: 'board_load_fail', ...errorSummary(error) });
      for (const ws of this.sockets) ws.close(SyncCloseCode.loadFailed, 'load failed');
      throw error;
    } finally {
      this.loading = null;
    }
  }

  /** Drops the live doc (it may hold a rejected update) and reloads it from the store. */
  private invalidate(): void {
    if (this.doc) this.reloadAfter(this.doc, Promise.resolve());
    else this.ready().catch(() => undefined);
  }

  /**
   * Takes `doc` out of service at once, since it may hold a rejected update nobody may
   * read, and reloads the live doc from the store once `stored` has settled: the
   * updates taken before the rejected one are stored by then (#141). The reload can
   * hold updates other instances stored but whose PUBLISH hasn't arrived yet, and those
   * no longer count as new when it does, so the sockets get them from the reload.
   */
  private reloadAfter(doc: Y.Doc, stored: Promise<void>): void {
    this.doc = null;
    // A `stored` that rejected has closed its sockets; the reload runs regardless.
    const reload = stored.catch(() => undefined).then(() => this.load());
    this.loading = reload;
    reload
      .then(
        (fresh) => {
          const stateVector = Y.encodeStateVector(doc);
          const missed = newIn(doc, Y.encodeStateAsUpdate(fresh, stateVector));
          if (!missed) return;
          // In pieces under the message limit when large (#235), one after another in
          // this turn, so nothing comes between them.
          for (const frame of reloadFrames(fresh, stateVector, missed, this.logSplitFail))
            this.broadcast(frame);
        },
        // `load` logs a failed load and closes the sockets.
        () => undefined,
      )
      // The sockets may have missed what the reload brought, so they re-sync (#221).
      .catch((error: unknown) => {
        this.resyncSockets();
        this.logFailure(error);
      })
      .finally(() => doc.destroy());
  }

  private async answerSyncStep1(ws: WebSocket, stateVector: Uint8Array): Promise<void> {
    // Each answer encodes and sends up to the whole board: one at a time per socket, and
    // only a few a minute (#24). A socket behind waits for its catch-up (#175).
    if (this.behind.has(ws) || !this.outbox.beginStep1(ws)) {
      this.log({ event: 'ws_rate_limited', reason: 'sync_step1' });
      ws.close(SyncCloseCode.rateLimited, 'rate limited');
      return;
    }
    const doc = await this.ready().catch(() => null);
    let frames: Uint8Array[] | null = null;
    try {
      if (doc) frames = syncStep2Frames(doc, stateVector, this.logSplitFail);
    } catch {
      ws.close(SyncCloseCode.invalidMessage, 'invalid state vector');
    }
    if (!frames) {
      this.outbox.abandonStep1(ws);
      return;
    }
    // Behind since it asked, so it is sent nothing: its catch-up brings the board instead.
    if (ws.readyState !== ws.OPEN || this.behind.has(ws)) return this.outbox.abandonStep1(ws);
    // A step 2 in pieces (#152) counts as one in flight, and nothing else is sent between them.
    const bytes = frames.reduce((sum, frame) => sum + frame.byteLength, 0);
    if (!this.outbox.sendStep2(ws, bytes)) return this.dropSlow(ws, 'cap');
    for (const frame of frames) ws.send(frame, { binary: true });
  }

  private readonly logSplitFail = (error: unknown): void =>
    this.log({ event: 'sync_step2_split_fail', ...errorSummary(error) });

  /**
   * Queues the handling of the updates in the inbox: as many as one append takes, all
   * that arrived while the queue was busy. Leftovers get the next turn.
   */
  private queueInbox(): void {
    this.queue = this.queue
      .then(() => this.drainInbox())
      .catch(() => {
        // Only a log sink that throws while reporting a failed batch gets here. Updates
        // still waiting get a turn of their own, so the inbox never stalls.
        if (this.inbox.size > 0) this.queueInbox();
      });
  }

  /** Handles the inbox batch by batch, until a take leaves it empty. */
  private async drainInbox(): Promise<void> {
    for (let more = true; more;) {
      const taken = this.inbox.take();
      more = taken.more;
      try {
        await this.handleUpdates(taken.batch);
      } catch (error) {
        // The live doc may hold updates of this batch that were never stored. Dropping it
        // means the senders' re-sync brings them back, and then they are stored.
        this.invalidate();
        // Keep the queue alive (and the room releasable) whatever went wrong.
        this.failBatch(taken.batch, error);
      }
    }
  }

  /** Closes the sockets of updates whose handling failed, so their clients re-sync. */
  private failBatch(batch: readonly { ws: WebSocket }[], error: unknown): void {
    for (const { ws } of batch) ws.close(SyncCloseCode.persistFailed, 'update failed');
    this.log({ event: 'update_fail', ...errorSummary(error) });
  }

  /**
   * Applies each update to the live doc in order, then stores those it took in one
   * append and relays them. An update that fails validation drops the doc, and the
   * reload waits until the ones taken before it are stored, so it doesn't lose them.
   */
  private async handleUpdates(batch: Inbound[]): Promise<void> {
    let accepted: Accepted[] = [];
    for (const { ws, update, receivedAt } of batch) {
      const doc = await this.ready().catch(() => null);
      if (!doc) continue;
      const gap = hasClockGap(doc, update);
      if (gap === null) {
        this.reject(ws, 'malformed');
        continue;
      }
      // Cheap pre-check: the client skipped updates we never got. Re-sync without touching the doc.
      if (gap) {
        this.resync(ws, doc);
        continue;
      }

      const applied: Uint8Array[] = [];
      const capture = (effective: Uint8Array, origin: unknown) => {
        if (origin === ws) applied.push(effective);
      };
      doc.on('update', capture);
      const result = applyValidatedUpdate(doc, update, {
        stateBytes: this.stateBytes,
        origin: ws,
      });
      doc.off('update', capture);
      if (!result.ok) {
        this.reloadAfter(doc, this.persist(accepted));
        accepted = [];
        if (result.reason !== 'missing-deps') this.reject(ws, result.reason);
        else this.resync(ws, await this.ready().catch(() => null));
        continue;
      }
      // Nothing new, e.g. a re-sent update after a reconnect: nothing to store or relay.
      const [effective] = applied;
      if (!effective) continue;

      this.stateBytes += effective.byteLength;
      if (this.stateBytes > MAX_SNAPSHOT_BYTES)
        this.stateBytes = Y.encodeStateAsUpdate(doc).byteLength;
      accepted.push({ ws, effective, receivedAt });
    }
    await this.persist(accepted);
  }

  /** Stores accepted updates in one append, then publishes and broadcasts each one. */
  private async persist(accepted: Accepted[]): Promise<void> {
    if (accepted.length === 0) return;
    try {
      const updates = accepted.map(({ effective }) => effective);
      await this.ctx.store.append(this.ctx.board.id, updates, this.ctx.instanceId);
    } catch (error) {
      // Closed before the log, so its senders resend on reconnect even when the log sink
      // throws: a mid-batch persist's rejection goes nowhere but `reloadAfter` (#222).
      this.invalidate();
      for (const { ws } of accepted) ws.close(SyncCloseCode.persistFailed, 'persist failed');
      this.log({ event: 'persist_fail', ...errorSummary(error) });
      return;
    }
    try {
      // Every update goes out before any is logged, so a failing log sink can't hold one back.
      for (const { ws, effective } of accepted) {
        const frame = updateFrame(effective);
        const missed = () => this.unsent.note(effective);
        if (!this.publish(frame, missed)) missed();
        this.broadcast(frame, ws);
      }
      for (const { effective, receivedAt } of accepted) {
        this.log({
          event: 'doc_update',
          bytes: effective.byteLength,
          batch: accepted.length,
          sync_latency_ms: Math.round((performance.now() - receivedAt) * 10) / 10,
        });
        this.countUpdate(effective.byteLength);
      }
    } catch (error) {
      this.failBatch(accepted, error);
    }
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
    if (due) this.compact();
  }

  /** Compacts in the background, unless a compaction is already running. */
  private compact(): void {
    if (this.compacting) return;
    this.compacting = true;
    const started = performance.now();
    const bytesAtStart = this.sinceSnapshotBytes;
    const run = this.ctx.store
      .compact(this.ctx.board.id)
      .then(({ rows, corrupt, corruptSnapshot }) => {
        this.logCorrupt(corrupt);
        if (corruptSnapshot !== null) this.logCorruptSnapshot(corruptSnapshot, true);
        this.sinceSnapshot = Math.max(0, this.sinceSnapshot - rows);
        // Updates that arrived while compacting are still in the tail.
        this.sinceSnapshotBytes = Math.max(0, this.sinceSnapshotBytes - bytesAtStart);
        this.log({ event: 'compact', rows, compact_ms: Math.round(performance.now() - started) });
      })
      .catch((error: unknown) => {
        this.logUnrecoverable(error);
        this.log({ event: 'compact_fail', ...errorSummary(error) });
      })
      // `waitUntil` may not handle a rejection, and a log sink can throw (#221).
      .catch(this.logFailure)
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
    this.takeIn(ws, entries);
  }

  /**
   * Applies presence from one of this instance's sockets or from another instance,
   * keeping only what its source may announce (#98): valid states, for client ids
   * nobody else owns. It goes to the local sockets, and if a socket here sent it, to
   * the other instances. `floor` is a departure the new states must be newer than.
   */
  private takeIn(
    source: PresenceSource<WebSocket>,
    entries: readonly AwarenessEntry[],
    floor?: number,
  ): boolean {
    const local = typeof source !== 'string';
    const { accepted, rejected, handovers } = this.presence.admit(
      source,
      entries,
      (id) => this.awareness.meta.get(id)?.clock,
      floor,
    );
    for (const reason of rejected) {
      this.log({ event: 'awareness_rejected', reason, ...(!local && { source: 'bus' }) });
    }
    this.relayPresence(source, accepted);
    for (const { id, floor: departure } of handovers) {
      // A claim refused at the clock cap doesn't take over: the owner's removal stands.
      if (!this.handOver(id, departure)) {
        this.relayPresence(source, [{ clientId: id, clock: departure, json: 'null' }]);
      }
    }
    return accepted.length > 0;
  }

  /** Applies admitted entries, relays them to the local sockets, and PUBLISHes a socket's. */
  private relayPresence(source: PresenceSource<WebSocket>, entries: AwarenessEntry[]): void {
    if (entries.length === 0) return;
    const local = typeof source !== 'string';
    const update = encodeAwarenessEntries(entries);
    applyAwarenessUpdate(this.awareness, update, source);
    this.broadcast(awarenessFrame(update), local ? source : undefined);
    if (local) this.presenceOut.add(entries.map(({ clientId }) => clientId));
  }

  /**
   * `id`'s owner let go of it. If someone claimed it meanwhile, their state replaces
   * the owner's with no departure in between, newer than `floor`; returns whether that
   * happened. It doesn't when there is no claim, or the claim is refused (its clock
   * would pass the cap), and then the caller applies the departure. A local owner's departure still goes to the other instances when the
   * claim came from one of them, so those holding the same claim hand over too.
   */
  private handOver(id: number, floor: number): boolean {
    const fromLocal = this.presence.ownedLocally(id);
    const claim = this.presence.release(id);
    if (!claim) return false;
    if (fromLocal && typeof claim.source === 'string') {
      const departure = encodeAwarenessEntries([{ clientId: id, clock: floor, json: 'null' }]);
      this.publish(awarenessFrame(departure));
    }
    return this.takeIn(claim.source, [claim.entry], floor);
  }

  /** The coalesced presence PUBLISH: the current state of every client that changed. */
  private publishPresence(clients: number[]): void {
    // An id another instance took over since it changed here is theirs to publish.
    const own = clients.filter((id) => !this.presence.ownedRemotely(id));
    for (const update of encodeAwarenessChunks(this.awareness, own)) {
      this.publish(awarenessFrame(update));
    }
  }

  private sendAwareness(ws: WebSocket): void {
    const clients = [...this.awareness.getStates().keys()];
    if (clients.length > 0) {
      this.send(ws, awarenessFrame(encodeAwarenessUpdate(this.awareness, clients)));
    }
  }

  private readonly onAwarenessUpdate = ({ removed }: { removed: number[] }, origin: unknown) => {
    // A state that timed out (30 s without a renewal) ends its owner's claim on the id.
    if (origin === 'timeout') {
      for (const id of removed) this.handOver(id, this.awareness.meta.get(id)?.clock ?? 0);
    }
    if (origin === DISCONNECT) {
      // Departed users vanish everywhere within one presence interval, not after the 30 s
      // timeout (AC-05).
      this.broadcast(awarenessFrame(encodeAwarenessUpdate(this.awareness, removed)));
      this.presenceOut.add(removed);
    }
  };

  private onBusMessage(message: BusMessage): void {
    if (message.origin === this.ctx.instanceId) return;
    try {
      this.fromBus(message);
    } catch (error) {
      // Anyone with Redis access can publish here; one bad frame must not crash the instance.
      this.log({ event: 'bus_frame_invalid', ...errorSummary(error) });
    }
  }

  private fromBus({ origin, data }: BusMessage): void {
    if (!instanceIdSchema.safeParse(origin).success) throw new Error('invalid bus origin');
    const control = decodeControlFrame(data);
    if (control?.type === 'hello') return this.welcome(origin);
    if (control?.type === 'reload') return this.onReload();
    if (control?.type === 'welcome') {
      return this.onWelcome(origin, control.to, control.awareness, data.byteLength);
    }
    const frame = decodeFrame(data);
    /** What local sockets get; null when the frame holds nothing new for them. */
    let relayed: Uint8Array | null = null;
    if (frame?.type === 'doc-update') relayed = this.applyFromBus(frame.update, data);
    else if (frame?.type === 'awareness')
      this.presenceFromBus(origin, frame.update, data.byteLength);
    else throw new Error('unknown frame');
    this.peers.seen();
    if (relayed) this.broadcast(relayed);
  }

  /**
   * Presence another instance published: checked like a socket's (#98), plus a size
   * cap on the frame, since no instance sends one over what a client may.
   */
  private presenceFromBus(origin: string, update: Uint8Array | null, frameBytes: number): void {
    if (frameBytes > MAX_MESSAGE_BYTES) throw new Error('presence frame too large');
    if (!update) return;
    const entries = decodeAwarenessUpdate(update);
    if (!entries) throw new Error('malformed presence');
    this.takeIn(origin, entries);
  }

  /**
   * Answers another instance's hello, with the presence of this instance's own
   * sockets: a lone instance hasn't been publishing it, and the newcomer has none.
   */
  private welcome(newcomer: string): void {
    this.peers.seen();
    this.replies.hello(newcomer);
  }

  /**
   * The welcome itself carries the last chunk of local presence; any before it go out
   * first as presence frames, so the newcomer has them all once the welcome counts.
   */
  private sendWelcome(to: string): void {
    const chunks = this.localPresenceChunks();
    const last = chunks.pop() ?? null;
    for (const chunk of chunks) this.publishNow(awarenessFrame(chunk));
    this.publishNow(welcomeFrame(to, last));
  }

  private publishLocalPresence(): void {
    for (const chunk of this.localPresenceChunks()) this.publishNow(awarenessFrame(chunk));
  }

  /** The presence states this instance's own sockets own, in PUBLISH-sized chunks. */
  private localPresenceChunks(): Uint8Array[] {
    const states = this.awareness.getStates();
    const local = this.presence.localIds().filter((id) => states.has(id));
    return encodeAwarenessChunks(this.awareness, local, PRESENCE_CHUNK_BYTES);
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
          try {
            const oversized = taken.update.byteLength > this.ctx.maxCatchUpBytes;
            if (oversized) this.log({ event: 'catch_up_reload', bytes: taken.update.byteLength });
            this.publishNow(oversized ? RELOAD_FRAME : updateFrame(taken.update), () => {
              taken.restore();
              this.catchUpMissedAt = performance.now();
              this.catchUpPeers();
            });
          } catch (error) {
            // Not sent: the updates wait for the next catch-up again (#221).
            taken.restore();
            throw error;
          }
        }
        this.publishLocalPresence();
      })
      // Keep the queue alive for the updates behind it.
      .catch((error: unknown) => {
        this.catchUpQueued = false;
        this.logSafely({ event: 'catch_up_fail', ...errorSummary(error) });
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

  private onWelcome(
    from: string,
    to: string,
    presence: Uint8Array | null,
    frameBytes: number,
  ): void {
    if (to !== this.ctx.instanceId) return this.peers.seen();
    this.peers.welcomed(from);
    this.presenceFromBus(from, presence, frameBytes);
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
    const effective = newIn(doc, update);
    if (!effective) return null;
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
      )
      // Either handler can throw: a log sink, `missed`, a catch-up (#221).
      .catch(this.logFailure);
  }

  private busPublish(data: Uint8Array): Promise<number> {
    return this.ctx.bus.publish(this.channel, { origin: this.ctx.instanceId, data });
  }

  private broadcast(frame: Uint8Array, except?: WebSocket): void {
    for (const peer of this.sockets) if (peer !== except) this.send(peer, frame);
  }

  private send(ws: WebSocket, frame: Uint8Array): void {
    if (ws.readyState !== ws.OPEN) return;
    if (this.behind.has(ws)) {
      if (!this.behind.skip(ws, frame)) this.dropSlow(ws, 'unreadable');
      return;
    }
    // The cap leaves out a sync step 2 still in flight (`SocketOutbox`, #24).
    if (!this.outbox.send(ws, frame.byteLength)) return this.fallBehind(ws, frame);
    ws.send(frame, { binary: true });
  }

  /**
   * The socket is the cap behind (#175). One that holds the board is sent nothing more
   * until it drains, then caught up from the live doc; the server holds no more for it
   * than the cap. One without the board yet, or out of answers, is dropped (#24).
   */
  private fallBehind(ws: WebSocket, frame: Uint8Array): void {
    if (!this.outbox.hasBoard(ws)) return this.dropSlow(ws, 'cap');
    if (!this.outbox.takeCatchUp(ws)) return this.dropSlow(ws, 'budget');
    if (!this.behind.fallBehind(ws, frame)) return this.dropSlow(ws, 'unreadable');
    this.log({ event: 'ws_behind', buffered: ws.bufferedAmount });
    this.behindCheck ??= setInterval(() => this.checkBehind(), BEHIND_CHECK_MS);
  }

  private checkBehind(): void {
    const { drained, stuck } = this.behind.check();
    for (const ws of stuck) this.dropSlow(ws, 'stalled');
    for (const ws of drained)
      this.catchUp(ws).catch((error: unknown) => this.failSocket(ws, error));
    this.stopBehindCheckIfIdle();
  }

  private stopBehindCheckIfIdle(): void {
    if (this.behind.size > 0) return;
    clearInterval(this.behindCheck);
    this.behindCheck = undefined;
  }

  /**
   * Sends a drained socket what it missed while behind (#175): the doc diff, in pieces
   * like a step 2, counted as the step 2 in flight; then a resync's step 1 and the
   * presence it skipped, departures included.
   */
  private async catchUp(ws: WebSocket): Promise<void> {
    // A load that fails closes the room's sockets.
    const doc = await this.ready().catch(() => null);
    const missed = doc && ws.readyState === ws.OPEN ? this.behind.take(ws, doc) : null;
    if (!doc || !missed) {
      this.behind.forget(ws);
      this.stopBehindCheckIfIdle();
      return;
    }
    const frames = missed.stateVector
      ? catchUpFrames(doc, missed.stateVector, this.logSplitFail)
      : [];
    const bytes = frames.reduce((sum, frame) => sum + frame.byteLength, 0);
    this.outbox.sendCatchUp(ws, bytes);
    for (const frame of frames) ws.send(frame, { binary: true });
    if (missed.step1) this.send(ws, syncStep1Frame(Y.encodeStateVector(doc)));
    const states = this.awareness.getStates();
    const presence = new Set([...states.keys(), ...missed.presence]);
    const known = [...presence].filter((id) => this.awareness.meta.has(id));
    if (known.length > 0) {
      this.send(ws, awarenessFrame(encodeAwarenessUpdate(this.awareness, known)));
    }
    this.stopBehindCheckIfIdle();
    this.log({ event: 'ws_caught_up', bytes, behind_ms: missed.behindMs });
  }

  /** Don't let one slow receiver grow memory without bound; it re-syncs on reconnect. */
  private dropSlow(ws: WebSocket, reason: 'cap' | 'budget' | 'stalled' | 'unreadable'): void {
    this.behind.forget(ws);
    this.log({ event: 'ws_slow_consumer', reason, buffered: ws.bufferedAmount });
    ws.close(SyncCloseCode.slowConsumer, 'slow consumer');
  }

  /** Stored updates the store skipped as corrupt: they don't parse or don't apply (ADR-004). */
  private logCorrupt(seqs: number[]): void {
    for (const seq of seqs) this.log({ event: 'persist_corrupt', seq });
  }

  /**
   * Logs what a load skipped. A snapshot rebuilt from its previous generation (#143) is
   * compacted right away, so later loads read a valid one.
   */
  private loaded(state: BoardState): void {
    this.logCorrupt(state.corrupt);
    if (state.corruptSnapshot === null) return;
    this.logCorruptSnapshot(state.corruptSnapshot, true);
    this.compact();
  }

  /** A corrupt snapshot with nothing to rebuild it from fails loads and compactions. */
  private logUnrecoverable(error: unknown): void {
    if (error instanceof CorruptSnapshotError) this.logCorruptSnapshot(error.uptoSeq, false);
  }

  /** A stored snapshot that didn't parse, or lost content (#143). */
  private logCorruptSnapshot(uptoSeq: number, recovered: boolean): void {
    this.log({ event: 'snapshot_corrupt', upto_seq: uptoSeq, recovered });
  }

  private log(event: Record<string, unknown>): void {
    this.ctx.log({ ...event, board: this.ctx.board.id, instance: this.ctx.instanceId });
  }

  /**
   * Logs from the end of a promise chain nobody awaits, where a log sink that throws
   * would leave an unhandled rejection in the gateway process (#221). Such a sink has
   * nowhere left to report its own failure, so it is dropped.
   */
  private logSafely(event: Record<string, unknown>): void {
    try {
      this.log(event);
    } catch {
      // The sink itself failed.
    }
  }

  /**
   * Work nobody awaits failed after `ws` may have missed frames it needed (its sync
   * step 2, its catch-up), so it is closed and its client re-syncs (#221).
   */
  private failSocket(ws: WebSocket, error: unknown): void {
    ws.close(SyncCloseCode.persistFailed, 'update failed');
    this.logFailure(error);
  }

  /** Closes every socket, so each client re-syncs, after a broadcast that may not have reached them all (#221). */
  private resyncSockets(): void {
    for (const ws of this.sockets) ws.close(SyncCloseCode.persistFailed, 'update failed');
  }

  /** Background work that failed, from a chain nobody awaits (#221). */
  private readonly logFailure = (error: unknown): void =>
    this.logSafely({ event: 'update_fail', ...errorSummary(error) });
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

/** The part of `update` that is new to `doc`, applied to it; null if none is. */
function newIn(doc: Y.Doc, update: Uint8Array): Uint8Array | null {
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
  return applied.length === 1 ? first : Y.mergeUpdates(applied);
}
