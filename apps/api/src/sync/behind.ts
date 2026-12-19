import * as Y from 'yjs';
import type { BufferedSocket } from './outbox';
import { decodeAwarenessUpdate, decodeFrame } from './protocol';

/** How often the queues of sockets that fell behind are checked (#175). */
export const BEHIND_CHECK_MS = 100;

/**
 * A socket behind whose queue hands no byte to the kernel for this long is stuck, and
 * closed (#175). The client's heartbeat gives up on a socket silent for as long
 * (ADR-003 point 7).
 */
export const BEHIND_STALL_MS = 25_000;

interface Behind {
  since: number;
  /** Whether any doc update was skipped (one that only deletes has no clocks). */
  doc: boolean;
  /** Per Yjs client, the lowest clock of the doc updates skipped. */
  clocks: Map<number, number>;
  /** Awareness client ids whose frames were skipped. */
  presence: Set<number>;
  /** Whether a sync step 1 (a resync's) was skipped. */
  step1: boolean;
  /** The socket's queue when it last shrank, and when that was. */
  buffered: number;
  progressAt: number;
  /** Its catch-up is being prepared. */
  catchingUp: boolean;
}

/** What a socket missed while behind, for its catch-up. */
export interface Missed {
  /**
   * The state vector the doc diff starts from, null if no doc update was skipped: the
   * doc's own, lowered to the first clock skipped for each client. A diff includes the
   * whole delete set, so deletions are covered too.
   */
  stateVector: Uint8Array | null;
  /** Awareness client ids whose frames were skipped. */
  presence: number[];
  step1: boolean;
  behindMs: number;
}

/**
 * The sockets that fell behind (#175). A socket whose queue would pass the slow-consumer
 * cap (#24, `SocketOutbox`) is sent nothing more until its queue has drained, so the
 * server holds no more for it than the cap. What it skipped is noted, not kept: the
 * clocks of the doc updates, from which the room's live doc gives the diff it missed,
 * and the awareness clients, whose current state it gets. One whose queue stops
 * shrinking for `stallMs` is stuck.
 */
export class BehindSockets<S extends BufferedSocket> {
  private readonly behind = new Map<S, Behind>();

  constructor(
    private readonly stallMs: number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get size(): number {
    return this.behind.size;
  }

  has(ws: S): boolean {
    return this.behind.has(ws);
  }

  /**
   * The socket falls behind, `frame` the first frame it doesn't get. Returns false if
   * the frame can't be read, so what the socket missed would be unknown; it isn't
   * behind then.
   */
  fallBehind(ws: S, frame: Uint8Array): boolean {
    const at = this.now();
    this.behind.set(ws, {
      since: at,
      doc: false,
      clocks: new Map(),
      presence: new Set(),
      step1: false,
      buffered: ws.bufferedAmount,
      progressAt: at,
      catchingUp: false,
    });
    if (this.skip(ws, frame)) return true;
    this.behind.delete(ws);
    return false;
  }

  /**
   * Notes a frame a behind socket doesn't get. Returns false if it can't be read: what
   * the socket missed is then unknown, and it must be closed.
   */
  skip(ws: S, frame: Uint8Array): boolean {
    const behind = this.behind.get(ws);
    if (!behind) return false;
    const decoded = decodeFrame(frame);
    switch (decoded?.type) {
      case 'doc-update': {
        let from: Map<number, number>;
        try {
          ({ from } = Y.parseUpdateMeta(decoded.update));
        } catch {
          return false;
        }
        behind.doc = true;
        for (const [client, clock] of from) {
          behind.clocks.set(client, Math.min(behind.clocks.get(client) ?? clock, clock));
        }
        return true;
      }
      case 'awareness': {
        const entries = decodeAwarenessUpdate(decoded.update);
        if (!entries) return false;
        for (const { clientId } of entries) behind.presence.add(clientId);
        return true;
      }
      case 'sync-step1':
        behind.step1 = true;
        return true;
      case 'heartbeat':
        // A reply to a heartbeat; the queue draining is the sign of life meanwhile.
        return true;
      default:
        return false;
    }
  }

  /**
   * Sorts the behind sockets not already catching up: those whose queue has drained,
   * now catching up, and those stuck for `stallMs`, which are forgotten.
   */
  check(): { drained: S[]; stuck: S[] } {
    const at = this.now();
    const drained: S[] = [];
    const stuck: S[] = [];
    for (const [ws, behind] of this.behind) {
      if (behind.catchingUp) continue;
      const buffered = ws.bufferedAmount;
      if (buffered === 0) {
        behind.catchingUp = true;
        drained.push(ws);
      } else if (buffered < behind.buffered) {
        behind.buffered = buffered;
        behind.progressAt = at;
      } else if (at - behind.progressAt >= this.stallMs) {
        this.behind.delete(ws);
        stuck.push(ws);
      }
    }
    return { drained, stuck };
  }

  /** Takes what the socket missed, measured against `doc`, and forgets it. */
  take(ws: S, doc: Y.Doc): Missed | null {
    const behind = this.behind.get(ws);
    if (!behind) return null;
    this.behind.delete(ws);
    let stateVector: Uint8Array | null = null;
    if (behind.doc) {
      const vector = Y.decodeStateVector(Y.encodeStateVector(doc));
      for (const [client, clock] of behind.clocks) {
        vector.set(client, Math.min(vector.get(client) ?? clock, clock));
      }
      stateVector = Y.encodeStateVector(vector);
    }
    return {
      stateVector,
      presence: [...behind.presence],
      step1: behind.step1,
      behindMs: Math.round(this.now() - behind.since),
    };
  }

  forget(ws: S): void {
    this.behind.delete(ws);
  }
}
