import {
  MAX_MESSAGE_BYTES,
  splitDocUpdate,
  splitStateAsUpdate,
  SyncCloseCode,
  SyncMessage,
  UploadQueue,
  type ConnectionStatus,
  type Upload,
} from '@nook/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import {
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
  type Awareness,
} from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { reconnectDelay } from './backoff';
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  startHeartbeat,
  type HeartbeatSocket,
} from './heartbeat';
import { lackedBy } from './serverLacks';
import { applyStep2 } from './step2';

/** How long a dropped connection may take to come back before the status says so (RT-10). */
export const RECONNECTING_AFTER_MS = 1_000;
/**
 * The same, after a planned rotation (4000) of a synced socket, which every connection
 * gets about every 280 s and which should go unnoticed (RT-07). On a deployment, the
 * new socket's upgrade took 0.8–1.3 s from a client far from `iad1` (#67), and a fresh
 * room may wait up to 1 s for its peers' welcomes before the sync round trip: about
 * 3 s at worst, so 5 s leaves margin. A reconnect slower than that still shows.
 */
export const RECONNECTING_AFTER_ROTATION_MS = 5_000;
/** Attempts in a row that may fail before the status turns Offline (RT-10). */
export const MAX_QUIET_FAILURES = 3;
/**
 * How long a socket must stay synced before its attempt counts as a success. A
 * gateway that syncs and then refuses the client's updates (4422, 4500, 1009, …)
 * would otherwise reset the backoff on every attempt and be retried twice a second.
 */
export const STABLE_AFTER_MS = HEARTBEAT_INTERVAL_MS;
/**
 * How long after the gateway's last readable sync frame on a socket not yet synced (its
 * step 1, or any sync update that applies: a step 2 piece or a relayed change) the
 * status may still say Syncing (issue 242): the silence the heartbeat allows. Heartbeat
 * replies don't count, so a gateway that answers them but sends no more of its step 2
 * turns back to Reconnecting.
 */
export const SYNCING_FOR_MS = HEARTBEAT_TIMEOUT_MS;

const OPEN = 1;

/** The parts of a browser `WebSocket` the provider uses. */
export interface SyncSocket extends HeartbeatSocket {
  binaryType: BinaryType;
}

/** The browser's connectivity signals, behind an interface so tests can drive them. */
export interface SyncEnvironment {
  /** False when the browser knows it has no network (`navigator.onLine`). */
  isOnline(): boolean;
  /** Calls back when the network comes and goes and when the tab becomes visible. */
  watch(handlers: { online(): void; offline(): void; visible(): void }): () => void;
}

/** A close by the gateway that refused what this client sent (ADR-007 limits). */
export interface SyncRejection {
  /** `updateRejected` (4422), `tooLarge` (1009) or `rateLimited` (4429). */
  code: number;
  /** The close reason: for 4422 the `DocUpdateError`, e.g. `too-many-objects`. */
  reason: string;
}

const REJECTION_CODES: ReadonlySet<number> = new Set([
  SyncCloseCode.updateRejected,
  SyncCloseCode.tooLarge,
  SyncCloseCode.rateLimited,
]);

/** Refusals of a change itself, which sending it again can't fix (unlike 4429's pace). */
const REFUSED_CHANGE_CODES: ReadonlySet<number> = new Set([
  SyncCloseCode.updateRejected,
  SyncCloseCode.tooLarge,
]);

/**
 * What a provider hands on with a doc it fetched after a refusal (issue 148), for the
 * provider that syncs that doc next.
 */
export interface SyncResume {
  /** The board refused a change for its size limit: keep only receiving. */
  receiveOnly: boolean;
  /** The status shown when the doc was handed over, so the top bar doesn't blink. */
  status: ConnectionStatus | null;
}

/** A doc holding just the gateway's state, fetched after it refused a change (issue 148). */
export interface SyncReset extends SyncResume {
  doc: Y.Doc;
}

/** How a connection's sync went, for the client metrics beacon (#27). */
export interface SyncTiming {
  /** From opening the socket to the gateway's sync step 2, in ms. */
  ms: number;
  /** Whether the board had synced before: on an earlier socket, or before a handover. */
  reconnect: boolean;
}

export interface SyncProviderOptions {
  url: string;
  doc: Y.Doc;
  awareness: Awareness;
  environment: SyncEnvironment;
  createSocket: (url: string) => SyncSocket;
  /** Called when the gateway closes the socket because it refused this client's frames. */
  onRejected?: (rejection: SyncRejection) => void;
  /**
   * Called once the gateway's state has been fetched into a new doc after it refused a
   * change this client sent (issue 148). The provider has stopped by then: the board swaps
   * `reset.doc` in for its own and syncs it with a new provider given `resumed`.
   */
  onReset: (reset: SyncReset) => void;
  /** Set when `doc` came from `onReset`: it holds only what the gateway sent. */
  resumed?: SyncResume;
  /** Called each time a socket syncs the board (not a fetch after a refusal), with its timing. */
  onSynced?: (timing: SyncTiming) => void;
  random?: () => number;
}

/** Whether a sync frame carrying `update` is within the gateway's 1 MB limit. */
function fitsInFrame(update: Uint8Array): boolean {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, SyncMessage.sync);
  encoding.writeVarUint(encoder, syncProtocol.messageYjsUpdate);
  encoding.writeVarUint(encoder, update.byteLength);
  return encoding.length(encoder) + update.byteLength <= MAX_MESSAGE_BYTES;
}

/**
 * The pieces `split` cuts `update` into. If it throws (a bug in the splitter), the
 * update goes whole, as before ADR-011: the gateway refuses it with 1009 and the
 * participant is told, instead of the error escaping into whoever changed the doc.
 */
function piecesOf(update: Uint8Array, split: () => Uint8Array[]): Uint8Array[] {
  try {
    return split();
  } catch (error) {
    console.error('Could not split a change too large for one frame', error);
    return [update];
  }
}

/**
 * What of `update` the gateway lacks by `stateVector` (issue 176). If diffing throws (a
 * bug, or a state vector Yjs can't read), the update goes whole, as before, instead of
 * the error escaping into whoever changed the doc.
 */
function lackedOrWhole(update: Uint8Array, stateVector: Uint8Array): Uint8Array | null {
  try {
    return lackedBy(update, stateVector);
  } catch (error) {
    console.error('Could not tell what of a change the gateway lacks', error);
    return update;
  }
}

/** y-protocols' sync step 2, for an update already encoded. */
function writeSyncStep2(encoder: encoding.Encoder, update: Uint8Array): void {
  encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep2);
  encoding.writeVarUint8Array(encoder, update);
}

function frame(type: number, write: (encoder: encoding.Encoder) => void): Uint8Array<ArrayBuffer> {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, type);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

/**
 * Keeps a board's Y.Doc and Awareness in sync with the gateway (`/api/sync/:slug`,
 * ADR-003) over one WebSocket at a time, and reports the connection status (RT-10).
 *
 * - Every open socket runs the y-protocols handshake, so whatever either side missed
 *   while apart (offline edits included) is exchanged on reconnect (RT-08).
 * - Every doc change not applied by this provider is sent: local edits, undo and
 *   redo (whose origin is the `Y.UndoManager`), and updates loaded from the cache.
 *   Only what the gateway lacks goes, by the state vector of its sync step 1 on this
 *   socket; until that arrives, the reply to it carries the change (issue 176). So a
 *   cache load landing after the handshake doesn't send the gateway what it has.
 * - Doc frames go out in order through one paced queue per socket, and a change
 *   whose frame would pass the gateway's 1 MB limit is sent in pieces (ADR-011), so
 *   an offline backlog of any size syncs.
 * - Drops reconnect with exponential backoff and jitter, which only resets once a
 *   socket has stayed synced for 10 s; a planned rotation
 *   (`close(4000)`) of a synced socket reconnects at once (RT-07).
 * - While the browser is offline it doesn't try at all, and it tries again as soon
 *   as the network is back or the tab becomes visible (RT-06).
 * - A heartbeat (ADR-003 point 7) catches sockets that die silently.
 * - A socket counts as synced only once the gateway's step 2 is all in: one that can't be
 *   decoded or applied, or leaves out what the gateway's step 1 said it holds, drops the
 *   socket like any unreadable frame (issue 224).
 * - A close that refuses this client's frames (4422, 1009, 4429) is reported through
 *   `onRejected`, so the board can tell the participant. After a refusal for the
 *   board's size limit it reconnects receive-only: it still gets everyone's changes,
 *   but sends no doc state of its own.
 * - A refused change (4422, 1009) would be refused again on every reconnect, since it
 *   stays in the doc. So the provider rolls the doc back instead (issue 148): it reconnects
 *   at once into a new, empty doc, receive-only and without presence, fetches the
 *   gateway's state, stops, and hands that doc over (`onReset`). What the gateway
 *   accepted is kept; the refused change, and what was sent after it on that socket,
 *   isn't. 4429 refuses only the pace, so it reconnects with backoff and sends again.
 *
 * Status: Live while synced; Reconnecting once disconnected for 1 s; Offline when
 * the browser is offline or more than 3 attempts in a row failed. Null until the
 * first connection has had 1 s to succeed. Syncing instead of Reconnecting while the
 * open socket's sync is under way: the gateway's step 1 or a sync update that applies
 * (a step 2 piece, or a change relayed meanwhile) arrived in the last 25 s (issue 242),
 * as on a slow first download of a large board. One that can't be read drops the socket.
 */
export class SyncProvider {
  private socket: SyncSocket | null = null;
  /** The doc updates waiting to go out on the current socket. */
  private uploads: UploadQueue | null = null;
  /** Removes the current socket's listeners and stops its heartbeat. */
  private detach: () => void = () => undefined;
  private synced = false;
  /** Connection attempts in a row that ended before staying synced for 10 s. */
  private failures = 0;
  /** Runs out once the current socket has stayed synced for `STABLE_AFTER_MS`. */
  private stableTimer: ReturnType<typeof setTimeout> | undefined;
  private stable = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /**
   * Runs out 1 s after the connection was lost (or first tried), or 5 s after a
   * planned rotation.
   */
  private grace: ReturnType<typeof setTimeout> | undefined;
  private graceOver = false;
  /**
   * Runs out `SYNCING_FOR_MS` after the gateway's last sync frame on the current socket,
   * while it isn't synced; set while it runs.
   */
  private syncingTimer: ReturnType<typeof setTimeout> | undefined;
  private status: ConnectionStatus | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly unwatch: () => void;
  private destroyed = false;
  /**
   * Set once the gateway refused a change because the board reached its size limit
   * (ADR-007), here or in the provider that handed this doc over: from then on it only
   * receives. A board already over the limit refuses even an empty step 2, so sending
   * one would be refused again on every reconnect.
   */
  private receiveOnly: boolean;
  /**
   * Whether the doc may hold something the gateway lacks: anything but a doc fetched
   * after a refusal, until it changes other than through this provider. A refusal
   * resets only a dirty doc, so a reset can't lead to another (issue 148).
   */
  private dirty: boolean;
  /** The doc being fetched after a refusal, which the gateway's state goes into. */
  private fetching: Y.Doc | null = null;
  /** The state vector of the gateway's sync step 1 on the current socket, once it came. */
  private serverState: Uint8Array | null = null;
  /** When the current socket was opened (`performance.now()`). */
  private connectedAt = 0;
  /** Whether the board synced before: on an earlier socket, or before a handover. */
  private syncedBefore: boolean;

  constructor(private readonly options: SyncProviderOptions) {
    this.receiveOnly = options.resumed?.receiveOnly ?? false;
    this.dirty = options.resumed === undefined;
    this.syncedBefore = options.resumed !== undefined;
    this.status = options.resumed?.status ?? null;
    options.doc.on('update', this.onDocUpdate);
    options.awareness.on('update', this.onAwarenessUpdate);
    this.unwatch = options.environment.watch({
      online: this.onOnline,
      offline: this.onOffline,
      visible: this.onVisible,
    });
    this.startGrace();
    // A Syncing handed over comes with its window: the gateway's whole step 2 has just
    // arrived on the fetch socket, so the sync is under way until this one goes Live,
    // drops, or hears nothing for `SYNCING_FOR_MS` (issue 242).
    if (this.status === 'syncing') this.syncFrameArrived();
    this.refreshStatus();
    if (options.environment.isOnline()) this.connect();
  }

  readonly getStatus = (): ConnectionStatus | null => this.status;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unwatch();
    this.options.doc.off('update', this.onDocUpdate);
    this.options.awareness.off('update', this.onAwarenessUpdate);
    clearTimeout(this.retry);
    clearTimeout(this.grace);
    clearTimeout(this.stableTimer);
    this.stopSyncing();
    const socket = this.socket;
    this.detach();
    this.socket = null;
    socket?.close(1000, 'board closed');
    this.listeners.clear();
    this.fetching?.destroy();
    this.fetching = null;
  }

  private connect(): void {
    if (this.destroyed || this.socket) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.serverState = null;
    this.connectedAt = performance.now();
    const socket = this.options.createSocket(this.options.url);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    // Only fed once the socket is open, and cleared when it's dropped (`detach`).
    const uploads = new UploadQueue(({ update, step2 }: Upload) =>
      socket.send(
        frame(SyncMessage.sync, (e) =>
          step2 ? writeSyncStep2(e, update) : syncProtocol.writeUpdate(e, update),
        ),
      ),
    );
    this.uploads = uploads;

    let stopHeartbeat: () => void = () => undefined;
    const onOpen = () => {
      // A dead socket may never fire `close`, so its death counts as the disconnect.
      stopHeartbeat = startHeartbeat(socket, { onDead: () => this.drop(false) });
      socket.send(frame(SyncMessage.sync, (e) => syncProtocol.writeSyncStep1(e, this.target())));
      if (!this.fetching && this.options.awareness.getLocalState() !== null) {
        this.sendAwareness(socket);
      }
    };
    const onMessage = (event: Event) => this.receive(socket, (event as MessageEvent).data);
    const onClose = (event: Event) => {
      const { code, reason } = event as CloseEvent;
      if (code === SyncCloseCode.updateRejected && reason === 'board-too-large') {
        this.receiveOnly = true;
      }
      const reset = REFUSED_CHANGE_CODES.has(code) && this.dirty && !this.fetching;
      if (reset) this.fetching = new Y.Doc();
      this.drop(code === SyncCloseCode.rotate, reset);
      if (REJECTION_CODES.has(code)) this.options.onRejected?.({ code, reason });
    };

    socket.addEventListener('open', onOpen);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    this.detach = () => {
      stopHeartbeat();
      uploads.clear();
      if (this.uploads === uploads) this.uploads = null;
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      this.detach = () => undefined;
    };
  }

  /**
   * Forgets the current socket and plans the next attempt. The socket's listeners and
   * heartbeat go with it, so a late `close` from it (after a heartbeat timeout, say)
   * never gets here: one disconnect schedules one reconnect.
   */
  private drop(rotated: boolean, now = false): void {
    this.detach();
    this.socket = null;
    const wasSynced = this.synced;
    const wasStable = this.stable;
    this.synced = false;
    this.stable = false;
    clearTimeout(this.stableTimer);
    this.stopSyncing();
    if (wasSynced) {
      this.startGrace(rotated ? RECONNECTING_AFTER_ROTATION_MS : RECONNECTING_AFTER_MS);
    }
    // A planned rotation is never a failure, however soon it comes.
    if (!wasStable && !(rotated && wasSynced)) this.failures += 1;
    // Others' presence can't be kept current while apart; the gateway resends it.
    const { awareness } = this.options;
    const others = [...awareness.getStates().keys()].filter((id) => id !== awareness.clientID);
    removeAwarenessStates(awareness, others, this);
    this.refreshStatus();
    this.scheduleReconnect(now || (rotated && wasSynced));
  }

  private scheduleReconnect(now: boolean): void {
    if (this.destroyed || !this.options.environment.isOnline()) return;
    if (now) {
      this.connect();
      return;
    }
    clearTimeout(this.retry);
    this.retry = setTimeout(
      () => this.connect(),
      reconnectDelay(this.failures, this.options.random),
    );
  }

  private receive(socket: SyncSocket, data: unknown): void {
    if (!(data instanceof ArrayBuffer)) return;
    try {
      const decoder = decoding.createDecoder(new Uint8Array(data));
      const type = decoding.readVarUint(decoder);
      if (type === SyncMessage.sync) {
        if (decoding.peekVarUint(decoder) === syncProtocol.messageYjsSyncStep1) {
          decoding.readVarUint(decoder);
          const stateVector = decoding.readVarUint8Array(decoder);
          // One that can't be read is no sign of a sync under way: it drops the socket.
          Y.decodeStateVector(stateVector);
          this.serverState = stateVector;
          // The reply is this client's state: not while receive-only or fetching.
          if (!this.receiveOnly && !this.fetching) this.sendStateAsUpdate(stateVector);
          this.syncFrameArrived();
          return;
        }
        if (decoding.peekVarUint(decoder) === syncProtocol.messageYjsSyncStep2) {
          decoding.readVarUint(decoder);
          this.receiveStep2(socket, decoding.readVarUint8Array(decoder));
          return;
        }
        if (!this.synced && decoding.peekVarUint(decoder) === syncProtocol.messageYjsUpdate) {
          decoding.readVarUint(decoder);
          this.receivePiece(socket, decoding.readVarUint8Array(decoder));
          return;
        }
        syncProtocol.readSyncMessage(decoder, encoding.createEncoder(), this.target(), this);
      } else if (this.fetching) {
        // Presence belongs to the doc this provider hands over, not the one it leaves.
        return;
      } else if (type === SyncMessage.awareness) {
        applyAwarenessUpdate(this.options.awareness, decoding.readVarUint8Array(decoder), this);
      } else if (type === SyncMessage.queryAwareness) {
        this.sendAwareness(socket);
      }
      // Heartbeat replies need no handling: any frame is a sign of life to the heartbeat.
    } catch (error) {
      console.warn('Dropped a sync connection after an unreadable frame', error);
      this.dropUnreadable(socket);
    }
  }

  /**
   * The gateway's sync step 2: synced once it's all in (issue 224). One that isn't (see
   * `applyStep2`) is treated like any unreadable frame: the socket is dropped and the
   * next one runs the handshake again, with backoff, so the status never says Live
   * without the gateway's state and turns Offline if it keeps failing.
   */
  private receiveStep2(socket: SyncSocket, update: Uint8Array): void {
    const failure = applyStep2(this.target(), update, this, this.serverState);
    if (failure) this.dropFailedSync(socket, `a sync step 2 that was ${failure}`);
    else if (this.fetching) this.handOver(this.fetching);
    else this.onSynced();
  }

  /**
   * A sync update on a socket not yet synced: a step 2 piece (issue 152), or another's
   * change relayed meanwhile. Only one that applies counts as the sync under way (issue
   * 242). One Yjs can't read or apply, which y-protocols would log and swallow, drops
   * the socket like an unreadable frame, so a gateway sending only those turns
   * Reconnecting, then Offline, and never holds the status on Syncing.
   */
  private receivePiece(socket: SyncSocket, update: Uint8Array): void {
    const failure = applyStep2(this.target(), update, this, null);
    if (failure) this.dropFailedSync(socket, `a sync update that was ${failure}`);
    else this.syncFrameArrived();
  }

  /**
   * Drops a socket whose sync failed (`what` says how). A doc being fetched after a
   * refusal starts again empty, so what it hands over holds only what a whole sync brought.
   */
  private dropFailedSync(socket: SyncSocket, what: string): void {
    console.warn(`Dropped a sync connection after ${what}`);
    if (this.fetching) {
      this.fetching.destroy();
      this.fetching = new Y.Doc();
    }
    this.dropUnreadable(socket);
  }

  private dropUnreadable(socket: SyncSocket): void {
    socket.close(SyncCloseCode.invalidMessage, 'invalid message');
    this.drop(false);
  }

  /** The doc the gateway's frames go into: the one being fetched, if any. */
  private target(): Y.Doc {
    return this.fetching ?? this.options.doc;
  }

  /** Stops, and hands the fetched doc to the board with what its next provider needs. */
  private handOver(doc: Y.Doc): void {
    this.fetching = null;
    const resume: SyncResume = { receiveOnly: this.receiveOnly, status: this.status };
    this.destroy();
    this.options.onReset({ doc, ...resume });
  }

  private onSynced(): void {
    if (this.synced) return;
    this.synced = true;
    this.stableTimer = setTimeout(() => {
      this.stable = true;
      this.failures = 0;
    }, STABLE_AFTER_MS);
    clearTimeout(this.grace);
    this.graceOver = false;
    this.stopSyncing();
    this.refreshStatus();
    const reconnect = this.syncedBefore;
    this.syncedBefore = true;
    this.options.onSynced?.({ ms: performance.now() - this.connectedAt, reconnect });
  }

  /**
   * A sync frame from the gateway arrived on the current socket: until it syncs, the
   * status says Syncing for `SYNCING_FOR_MS` after the latest one (issue 242).
   */
  private syncFrameArrived(): void {
    if (this.synced) return;
    clearTimeout(this.syncingTimer);
    this.syncingTimer = setTimeout(() => {
      this.syncingTimer = undefined;
      this.refreshStatus();
    }, SYNCING_FOR_MS);
    this.refreshStatus();
  }

  /** The socket synced or went: no Syncing until the next one's gateway sends. */
  private stopSyncing(): void {
    clearTimeout(this.syncingTimer);
    this.syncingTimer = undefined;
  }

  private startGrace(ms = RECONNECTING_AFTER_MS): void {
    clearTimeout(this.grace);
    this.graceOver = false;
    this.grace = setTimeout(() => {
      this.graceOver = true;
      this.refreshStatus();
    }, ms);
  }

  private refreshStatus(): void {
    let next = this.status;
    if (!this.options.environment.isOnline()) next = 'offline';
    else if (this.synced) next = 'live';
    else if (this.failures > MAX_QUIET_FAILURES) next = 'offline';
    // A grace holds back the change from Live, Offline or nothing shown yet. Between
    // Reconnecting and Syncing, the status follows the socket at once.
    else if (this.graceOver || this.status === 'reconnecting' || this.status === 'syncing') {
      next = this.syncingTimer === undefined ? 'reconnecting' : 'syncing';
    }
    if (next === this.status) return;
    this.status = next;
    for (const listener of [...this.listeners]) listener();
  }

  private sendAwareness(socket: SyncSocket): void {
    const { awareness } = this.options;
    const update = encodeAwarenessUpdate(awareness, [awareness.clientID]);
    socket.send(frame(SyncMessage.awareness, (e) => encoding.writeVarUint8Array(e, update)));
  }

  private openSocket(): SyncSocket | null {
    return this.socket?.readyState === OPEN ? this.socket : null;
  }

  /**
   * Sync step 2: everything the gateway lacks, given its state vector. In one frame
   * when that fits within the gateway's 1 MB limit, else in pieces (ADR-011).
   */
  private sendStateAsUpdate(stateVector: Uint8Array): void {
    const { doc } = this.options;
    const update = Y.encodeStateAsUpdate(doc, stateVector);
    if (fitsInFrame(update)) this.uploads?.push(update, true);
    else {
      const pieces = piecesOf(update, () => splitStateAsUpdate(doc, stateVector));
      for (const piece of pieces) this.uploads?.push(piece);
    }
  }

  /**
   * Changes made while no socket is open, or before the gateway's sync step 1 came, are
   * not lost: the reply to the next step 1 sends them. After it, only what the gateway
   * lacks by that step's state vector goes (issue 176).
   */
  private readonly onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return;
    this.dirty = true;
    const { serverState } = this;
    if (this.receiveOnly || this.fetching || !this.openSocket() || !serverState) return;
    const lacked = lackedOrWhole(update, serverState);
    if (!lacked) return;
    const pieces = fitsInFrame(lacked)
      ? [lacked]
      : piecesOf(lacked, () => splitDocUpdate(this.options.doc, lacked));
    for (const piece of pieces) this.uploads?.push(piece);
  };

  /** Only this participant's own presence is ever sent; others' comes from the gateway. */
  private readonly onAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    const socket = this.openSocket();
    if (origin === this || !socket || this.fetching) return;
    const { clientID } = this.options.awareness;
    const { added, updated, removed } = changes;
    if ([...added, ...updated, ...removed].includes(clientID)) this.sendAwareness(socket);
  };

  private readonly onOnline = () => {
    this.failures = 0;
    // Keep showing Offline until the connection is back, or for at most 1 s.
    this.startGrace();
    this.refreshStatus();
    this.connect();
  };

  private readonly onOffline = () => {
    clearTimeout(this.retry);
    this.retry = undefined;
    const socket = this.socket;
    if (socket) {
      socket.close(1000, 'offline');
      this.drop(false);
    }
    this.refreshStatus();
  };

  private readonly onVisible = () => {
    if (this.retry === undefined || !this.options.environment.isOnline()) return;
    this.connect();
  };
}
