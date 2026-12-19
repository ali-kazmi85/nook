import { createTokenBucket, type TokenBucket } from '../rate-limit';

/** The part of a ws socket the outbox reads. */
export interface BufferedSocket {
  /** Bytes queued for sending and not yet handed to the kernel. */
  readonly bufferedAmount: number;
}

/** Full-board answers (sync step 2) one socket may ask for per minute, after the first (#24). */
export const STEP1_ANSWERS_PER_MINUTE = 3;

interface Step2 {
  /** Size of the socket's last sync step 2. */
  bytes: number;
  /** Bytes queued on the socket after it; they drain only once it has. */
  after: number;
}

/**
 * What each socket may have queued (#24, ADR-007). A sync step 2 carries the whole
 * board, up to the 20 MB snapshot limit, and a joiner on a slow link takes a while to
 * read it. So the cap on unsent bytes (`maxBufferedBytes`, for slow consumers) counts
 * only what is queued *besides* the step 2 still in flight: cursors, updates and
 * heartbeat replies keep flowing during the download, and a socket that stops reading
 * is still closed once it falls more than the cap behind beyond its step 2. The queue
 * is FIFO, so the step 2 has drained once fewer bytes are queued than were sent after it.
 *
 * Answering a sync step 1 costs encoding and sending the board, so a socket gets one
 * answer at a time, and at most `STEP1_ANSWERS_PER_MINUTE` a minute after the first.
 */
export class SocketOutbox {
  private readonly step2 = new WeakMap<BufferedSocket, Step2>();
  private readonly answering = new WeakSet<BufferedSocket>();
  /** Sockets that were sent a sync step 2, so hold the board (#175). */
  private readonly answered = new WeakSet<BufferedSocket>();
  private readonly step1Budget = new WeakMap<BufferedSocket, TokenBucket>();

  constructor(
    private readonly maxBufferedBytes: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Bytes of the socket's last sync step 2 still queued. */
  step2InFlight(ws: BufferedSocket): number {
    const step2 = this.step2.get(ws);
    if (!step2) return 0;
    const left = Math.min(step2.bytes, Math.max(0, ws.bufferedAmount - step2.after));
    if (left === 0) this.step2.delete(ws);
    return left;
  }

  /**
   * Whether the socket may ask for the board now: no answer of its own is being
   * prepared or still draining, and it is within its per-minute budget. If so, the
   * caller must follow with `sendStep2` or `abandonStep1`.
   */
  beginStep1(ws: BufferedSocket): boolean {
    if (this.answering.has(ws) || this.step2InFlight(ws) > 0) return false;
    let budget = this.step1Budget.get(ws);
    if (!budget) {
      budget = createTokenBucket(
        1 + STEP1_ANSWERS_PER_MINUTE,
        STEP1_ANSWERS_PER_MINUTE / 60,
        this.now,
      );
      this.step1Budget.set(ws, budget);
    }
    if (!budget.take(1)) return false;
    this.answering.add(ws);
    return true;
  }

  /** The answer begun by `beginStep1` won't be sent (the board didn't load, say). */
  abandonStep1(ws: BufferedSocket): void {
    this.answering.delete(ws);
  }

  /** Whether a sync step 2 of `bytes` may be queued; if so, it is counted as in flight. */
  sendStep2(ws: BufferedSocket, bytes: number): boolean {
    this.answering.delete(ws);
    if (ws.bufferedAmount - this.step2InFlight(ws) > this.maxBufferedBytes) return false;
    this.step2.set(ws, { bytes, after: 0 });
    this.answered.add(ws);
    return true;
  }

  /** Whether the socket was sent a sync step 2: only such a socket can be caught up (#175). */
  hasBoard(ws: BufferedSocket): boolean {
    return this.answered.has(ws);
  }

  /**
   * Whether the socket may be caught up after falling behind (#175): a catch-up costs
   * encoding a diff of the board, like an answer to a step 1, so it takes one from the
   * same budget.
   */
  takeCatchUp(ws: BufferedSocket): boolean {
    return this.step1Budget.get(ws)?.take(1) ?? false;
  }

  /**
   * Counts a catch-up of `bytes` as the step 2 in flight (#175), so frames sent after it
   * flow while it downloads. Sent once the socket's queue has drained, so nothing is
   * queued before it.
   */
  sendCatchUp(ws: BufferedSocket, bytes: number): void {
    this.step2.set(ws, { bytes, after: 0 });
  }

  /** Whether any other frame of `bytes` may be queued; if so, it is counted. */
  send(ws: BufferedSocket, bytes: number): boolean {
    const behind = ws.bufferedAmount - this.step2InFlight(ws);
    if (behind + bytes > this.maxBufferedBytes) return false;
    const step2 = this.step2.get(ws);
    if (step2) step2.after += bytes;
    return true;
  }
}
