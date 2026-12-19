import { MAX_MESSAGE_BYTES } from '@nook/shared';

/** The most updates one append stores (#141): a bound on one INSERT's parameters. */
export const MAX_BATCH_UPDATES = 256;

/** The most bytes of updates one append stores, unless a single update is larger. */
export const MAX_BATCH_BYTES = MAX_MESSAGE_BYTES;

/**
 * Doc updates from a room's sockets that wait for the room's queue (#141). The queue
 * takes them in batches: everything that arrived while the previous append was in
 * flight goes into the next one, so a board stores more than one update per
 * transaction when they come in faster than Postgres commits.
 */
export class UpdateInbox<T extends { update: Uint8Array }> {
  private readonly items: T[] = [];

  /** How many updates are waiting. */
  get size(): number {
    return this.items.length;
  }

  /** Adds an update. True when the inbox was empty, so the caller queues a `take`. */
  push(item: T): boolean {
    this.items.push(item);
    return this.items.length === 1;
  }

  /**
   * Takes the oldest updates, at most `MAX_BATCH_UPDATES` and `MAX_BATCH_BYTES` (and
   * always at least one), and whether more are left, for which the caller queues
   * another `take`.
   */
  take(): { batch: T[]; more: boolean } {
    let bytes = 0;
    let count = 0;
    for (const { update } of this.items) {
      bytes += update.byteLength;
      if (count === MAX_BATCH_UPDATES || (count > 0 && bytes > MAX_BATCH_BYTES)) break;
      count += 1;
    }
    const batch = this.items.splice(0, count);
    return { batch, more: this.items.length > 0 };
  }
}
