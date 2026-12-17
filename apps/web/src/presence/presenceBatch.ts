import type { Awareness } from 'y-protocols/awareness';
import { createThrottle, type Throttle } from '@/canvas/throttle';

/**
 * Presence goes out at most this often: 15 Hz (ADR-003). The gateway closes a socket
 * that sends more than 30 awareness frames at once or 20 a second.
 */
export const PRESENCE_BROADCAST_INTERVAL = 1000 / 15;

/**
 * Batches this tab's presence changes into at most one awareness update per interval,
 * so a cursor, a stroke and a selection changing together share frames, and no gesture
 * can outrun the gateway's budget.
 */
export interface PresenceBatch {
  /** Sets fields with the next batch. Everything frequent goes this way. */
  schedule(fields: Record<string, unknown>): void;
  /**
   * Sets fields now, with whatever was waiting, for rare clears that shouldn't wait (a
   * finished stroke). It counts toward the rate: the next batch waits a full interval.
   */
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
    // Through the throttle, so this write starts the next interval.
    this.throttle.schedule(null);
    this.throttle.flush();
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
