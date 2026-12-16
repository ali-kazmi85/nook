import { BoardDocError, updateObjects, type BoardObject } from '@nook/shared';
import type * as Y from 'yjs';
import { createThrottle, type Throttle } from './throttle';
import { geometryPatch } from './transform';

/** How often a gesture in progress is written to the doc, so others see it move (T13). */
export const LIVE_EDIT_INTERVAL = 50;

/** Shows objects as a gesture has them so far, over the doc's version; null ends that. */
export type PreviewObjects = (objects: ReadonlyMap<string, BoardObject> | null) => void;

/**
 * One move or transform of a selection. Every step shows locally at once through
 * `preview`; the doc gets a throttled live transaction every 50 ms and one final
 * transaction when the gesture ends.
 */
export class LiveEdit {
  private latest: ReadonlyMap<string, BoardObject>;
  private readonly throttle: Throttle<ReadonlyMap<string, BoardObject>>;
  private ended = false;

  constructor(
    private readonly doc: Y.Doc,
    /** The objects as the gesture started, by id. */
    readonly base: ReadonlyMap<string, BoardObject>,
    private readonly preview: PreviewObjects,
    private readonly onError: (error: BoardDocError) => void,
  ) {
    this.latest = base;
    this.throttle = createThrottle((objects) => this.write(objects), LIVE_EDIT_INTERVAL);
  }

  /** An object as the gesture has it now. */
  current(id: string): BoardObject | undefined {
    return this.latest.get(id);
  }

  update(objects: ReadonlyMap<string, BoardObject>): void {
    if (this.ended) return;
    this.latest = objects;
    this.preview(objects);
    this.throttle.schedule(objects);
  }

  /** Writes where the gesture ended up, in one transaction, and drops the preview. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.throttle.cancel();
    if (this.latest !== this.base) this.write(this.latest);
    this.preview(null);
  }

  private write(objects: ReadonlyMap<string, BoardObject>): void {
    const updates = [...objects.values()].flatMap((after) => {
      const before = this.base.get(after.id);
      return before ? [{ id: after.id, patch: geometryPatch(before, after) }] : [];
    });
    try {
      updateObjects(this.doc, updates);
    } catch (error) {
      if (!(error instanceof BoardDocError)) throw error;
      this.onError(error);
    }
  }
}
