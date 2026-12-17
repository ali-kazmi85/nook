import type { Awareness } from 'y-protocols/awareness';
import { createThrottle, type Throttle } from '@/canvas/throttle';

/**
 * Frequent presence fields (cursor, stroke in progress) go out at most this often:
 * 15 Hz (ADR-003). The gateway allows 20 awareness frames a second per socket.
 */
export const PRESENCE_BROADCAST_INTERVAL = 1000 / 15;

/**
 * Batches this tab's frequent presence changes into one awareness update per interval,
 * so a cursor and a stroke drawn at the same time share frames instead of doubling them.
 */
export interface PresenceBatch {
  /** Sets fields with the next batch. */
  schedule(fields: Record<string, unknown>): void;
  /** Sets fields now, with whatever was waiting. */
  publish(fields: Record<string, unknown>): void;
}

/** Equal as presence: identical, both unset or null, or arrays of identical items (ids). */
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => item === b[i]);
  }
  return (a ?? null) === (b ?? null);
}

class AwarenessBatch implements PresenceBatch {
  private pending: Record<string, unknown> = {};
  private readonly throttle: Throttle<null>;

  constructor(
    private readonly awareness: Awareness,
    interval: number,
  ) {
    this.throttle = createThrottle(() => this.write(), interval);
    awareness.once('destroy', () => this.throttle.cancel());
  }

  schedule(fields: Record<string, unknown>): void {
    Object.assign(this.pending, fields);
    this.throttle.schedule(null);
  }

  publish(fields: Record<string, unknown>): void {
    Object.assign(this.pending, fields);
    this.throttle.cancel();
    this.write();
  }

  /** Writes the waiting fields, unless they change nothing: every write is a frame. */
  private write(): void {
    const fields = this.pending;
    this.pending = {};
    const state = this.awareness.getLocalState();
    // A closed board's awareness has no local state, and must not get one back.
    if (state === null) return;
    if (Object.entries(fields).every(([field, value]) => same(state[field], value))) return;
    this.awareness.setLocalState({ ...state, ...fields });
  }
}

const batches = new WeakMap<Awareness, PresenceBatch>();

/** The one batch for an awareness, so every presence feature shares its frames. */
export function presenceBatchFor(awareness: Awareness): PresenceBatch {
  let batch = batches.get(awareness);
  if (!batch) {
    batch = new AwarenessBatch(awareness, PRESENCE_BROADCAST_INTERVAL);
    batches.set(awareness, batch);
  }
  return batch;
}
