import { MESSAGE_BYTE_BUDGET } from './doc/limits';
import { UPDATE_PIECE_BYTES } from './doc/splitUpdate';
import * as Y from 'yjs';

/**
 * Doc bytes a socket may send at once, and per second after that: half the gateway's
 * per-connection budget (ADR-011), so a burst the network bunches up still fits in it.
 */
export const UPLOAD_BURST_BYTES = MESSAGE_BYTE_BUDGET.burst / 2;
export const UPLOAD_BYTES_PER_SECOND = MESSAGE_BYTE_BUDGET.perSecond / 2;

export interface Upload {
  update: Uint8Array;
  /** Sent as a sync step 2 (the reply to the gateway's step 1) rather than an update. */
  step2: boolean;
}

/**
 * The doc updates one socket sends, in order and paced (ADR-011): a token bucket of
 * `UPLOAD_BURST_BYTES`, refilled at `UPLOAD_BYTES_PER_SECOND`. Updates that wait merge
 * while they fit in one piece, so a backlog doesn't become a burst of frames either.
 * An update larger than the whole bucket goes once the bucket is full.
 */
export class UploadQueue {
  private readonly waiting: Upload[] = [];
  private tokens = UPLOAD_BURST_BYTES;
  private refilledAt: number;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly send: (upload: Upload) => void,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.refilledAt = now();
  }

  push(update: Uint8Array, step2 = false): void {
    const last = this.waiting.at(-1);
    if (last && last.update.byteLength + update.byteLength <= UPDATE_PIECE_BYTES) {
      last.update = Y.mergeUpdates([last.update, update]);
    } else {
      this.waiting.push({ update, step2 });
    }
    if (this.timer === undefined) this.flush();
  }

  /** Drops whatever is waiting, for a socket that closed: the next handshake resends it. */
  clear(): void {
    this.waiting.length = 0;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private flush(): void {
    const now = this.now();
    this.tokens = Math.min(
      UPLOAD_BURST_BYTES,
      this.tokens + ((now - this.refilledAt) / 1000) * UPLOAD_BYTES_PER_SECOND,
    );
    this.refilledAt = now;
    for (let head = this.waiting[0]; head; head = this.waiting[0]) {
      const bytes = head.update.byteLength;
      if (bytes > this.tokens && this.tokens < UPLOAD_BURST_BYTES) {
        const wait =
          ((Math.min(bytes, UPLOAD_BURST_BYTES) - this.tokens) * 1000) / UPLOAD_BYTES_PER_SECOND;
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.flush();
        }, Math.ceil(wait));
        return;
      }
      this.waiting.shift();
      this.tokens -= bytes;
      this.send(head);
    }
  }
}
