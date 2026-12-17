import { MAX_MESSAGE_BYTES } from '@nook/shared';
import type { Awareness } from 'y-protocols/awareness';
import { encodeAwarenessEntries, type AwarenessEntry } from './protocol';

/**
 * Limits a board's presence PUBLISHes to one per `intervalMs` on this instance
 * (ADR-003: about 10 Hz per board, #52), however many sockets move their cursors.
 *
 * The first change after a quiet interval goes out at once. Changes during the
 * interval only mark their client ids, and at its end one flush carries the
 * latest state of each of them. Receivers keep the highest clock per client, so
 * skipping the intermediate states loses nothing they would have kept.
 */
export class AwarenessCoalescer {
  private readonly dirty = new Set<number>();
  private lastFlush = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private readonly intervalMs: number;
  private readonly send: (clients: number[]) => void;

  constructor(intervalMs: number, send: (clients: number[]) => void) {
    this.intervalMs = intervalMs;
    this.send = send;
  }

  /** Marks these clients' presence as changed, to be published within one interval. */
  add(clients: Iterable<number>): void {
    if (this.closed) return;
    for (const id of clients) this.dirty.add(id);
    if (this.dirty.size === 0 || this.timer) return;
    const wait = this.lastFlush + this.intervalMs - performance.now();
    if (wait <= 0) return this.flush();
    this.timer = setTimeout(() => this.flush(), wait);
  }

  /** Publishes every pending change now, e.g. before the room closes. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.dirty.size === 0) return;
    const clients = [...this.dirty];
    this.dirty.clear();
    this.lastFlush = performance.now();
    this.send(clients);
  }

  /** Drops pending changes and the timer; later changes are ignored. */
  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dirty.clear();
  }
}

/**
 * Encodes the current presence of `clients` (null for those who left) as awareness
 * updates of at most `maxBytes` each, so a coalesced frame is never bigger than a
 * client may send in one (`MAX_MESSAGE_BYTES`). An entry is never split: one over
 * the cap goes out in an update of its own.
 */
export function encodeAwarenessChunks(
  awareness: Awareness,
  clients: number[],
  maxBytes = MAX_MESSAGE_BYTES - 16,
): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let batch: AwarenessEntry[] = [];
  let batchBytes = 0;
  for (const clientId of clients) {
    const meta = awareness.meta.get(clientId);
    if (!meta) continue;
    const json = JSON.stringify(awareness.getStates().get(clientId) ?? null);
    // Varuints for id and clock plus the string's length prefix: at most 25 bytes.
    const bytes = Buffer.byteLength(json) + 25;
    if (batch.length > 0 && batchBytes + bytes > maxBytes) {
      chunks.push(encodeAwarenessEntries(batch));
      batch = [];
      batchBytes = 0;
    }
    batch.push({ clientId, clock: meta.clock, json });
    batchBytes += bytes;
  }
  if (batch.length > 0) chunks.push(encodeAwarenessEntries(batch));
  return chunks;
}
