import { getObjectsMap, LOCAL_ORIGIN, type ObjectMap } from '@nook/shared';
import * as Y from 'yjs';

/** Changes closer together than this merge into one undo step (ADR-005). */
export const CAPTURE_TIMEOUT = 500;

export interface UndoState {
  canUndo: boolean;
  canRedo: boolean;
}

/** How the history reads the selection when a step is recorded and puts it back on undo. */
export interface SelectionBinding {
  get(): readonly string[];
  restore(ids: readonly string[]): void;
}

const SELECTION_META = 'selection';

/**
 * This participant's undo history (CAN-07, ADR-005): a `Y.UndoManager` over the
 * objects map that tracks only `LOCAL_ORIGIN`, so undo never reverts someone else's
 * work. Changes within 500 ms merge into one step. A gesture holds a step open from
 * start to end (`beginStep`/`endStep`) however long it pauses, and starts a new one.
 * Each step remembers the selection before it, which undo and redo restore.
 */
export class UndoHistory {
  private readonly manager: Y.UndoManager;
  private readonly listeners = new Set<() => void>();
  private state: UndoState = { canUndo: false, canRedo: false };
  private depth = 0;
  private draft: { id: string; step: unknown } | null = null;
  private selection: SelectionBinding | null = null;
  private lastBurst: { kind: string; step: unknown } | null = null;
  /** Set while a discarded draft is undone, which must not touch the selection. */
  private quiet = false;
  private readonly objects: Y.Map<ObjectMap>;

  constructor(
    doc: Y.Doc,
    /** Shorter in tests: Yjs keeps its own reference to `Date.now`, which fake timers can’t replace. */
    private readonly captureTimeout = CAPTURE_TIMEOUT,
  ) {
    this.objects = getObjectsMap(doc);
    this.manager = new Y.UndoManager(this.objects, {
      trackedOrigins: new Set([LOCAL_ORIGIN]),
      captureTimeout,
    });
    this.manager.on('stack-item-added', ({ stackItem }) => {
      stackItem.meta.set(SELECTION_META, this.selection?.get() ?? []);
      this.changed();
    });
    this.manager.on('stack-item-popped', ({ stackItem }) => {
      const ids = stackItem.meta.get(SELECTION_META) as readonly string[] | undefined;
      // Objects removed since the step was recorded (by others, too) can't be selected.
      if (ids && !this.quiet) this.selection?.restore(ids.filter((id) => this.objects.has(id)));
      this.changed();
    });
    this.manager.on('stack-cleared', () => this.changed());
  }

  /** Undoes this participant's last step. Does nothing while a step or draft is open. */
  undo(): boolean {
    return !this.busy() && this.manager.undo() !== null;
  }

  redo(): boolean {
    return !this.busy() && this.manager.redo() !== null;
  }

  /** Starts a fresh step that everything joins until the matching `endStep`. Nests. */
  beginStep(): void {
    if (this.depth === 0) this.manager.stopCapturing();
    this.depth += 1;
    this.updateTimeout();
  }

  endStep(): void {
    if (this.depth === 0) return;
    this.depth -= 1;
    this.updateTimeout();
    // An open draft keeps its step going: typing joins the add (`beginDraft`).
    if (this.depth === 0 && !this.draft) this.manager.stopCapturing();
  }

  /** Runs one discrete change as its own step. */
  step<T>(change: () => T): T {
    this.beginStep();
    try {
      return change();
    } finally {
      this.endStep();
    }
  }

  /**
   * Runs a change that merges with the ones just before it (within the capture timeout)
   * only if they were the same kind, with nothing else recorded in between: a burst of
   * arrow-key nudges is one step, but never part of an earlier, different change.
   */
  burst<T>(kind: string, change: () => T): T {
    const continues = this.lastBurst?.kind === kind && this.lastBurst.step === this.top();
    if (!continues && this.depth === 0) this.manager.stopCapturing();
    const result = change();
    this.lastBurst = { kind, step: this.top() };
    return result;
  }

  /**
   * A text box was just added and opened for typing: the step that added it stays open
   * while it is edited, so adding and typing undo together, until `endDraft` or
   * `discardDraft`. A gesture started meanwhile still begins its own step.
   */
  beginDraft(id: string): void {
    if (this.draft) this.endDraft(this.draft.id);
    this.draft = { id, step: this.top() };
    this.updateTimeout();
  }

  /** Editing the draft ended with the text box kept: whatever comes next is a new step. */
  endDraft(id: string): void {
    if (this.draft?.id !== id) return;
    this.draft = null;
    this.updateTimeout();
    this.manager.stopCapturing();
  }

  /**
   * Editing the draft ended with it empty: it is taken back by undoing its own step,
   * which leaves the history (and the redo stack) with no trace of it, instead of an
   * undo that does nothing. False when that step isn't the latest (something else was
   * recorded since); the caller then removes the text box as a change of its own.
   */
  discardDraft(id: string): boolean {
    const draft = this.draft;
    if (draft?.id !== id) return false;
    this.endDraft(id);
    if (draft.step === undefined || this.top() !== draft.step) return false;
    this.quiet = true;
    try {
      this.manager.undo();
    } finally {
      this.quiet = false;
    }
    this.manager.redoStack.pop();
    this.changed();
    return true;
  }

  /** Lets steps record and restore the selection; returns the unbind. */
  bindSelection(binding: SelectionBinding): () => void {
    this.selection = binding;
    return () => {
      if (this.selection === binding) this.selection = null;
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): UndoState => this.state;

  private busy(): boolean {
    return this.depth > 0 || this.draft !== null;
  }

  private top(): unknown {
    return this.manager.undoStack.at(-1);
  }

  /** No timeout while a gesture or draft is open: it stays one step however long it takes. */
  private updateTimeout(): void {
    this.manager.captureTimeout = this.busy() ? Number.POSITIVE_INFINITY : this.captureTimeout;
  }

  private changed(): void {
    const canUndo = this.manager.canUndo();
    const canRedo = this.manager.canRedo();
    if (canUndo === this.state.canUndo && canRedo === this.state.canRedo) return;
    this.state = { canUndo, canRedo };
    for (const listener of this.listeners) listener();
  }
}

const histories = new WeakMap<Y.Doc, UndoHistory>();

/** The undo history of a board doc; it goes away with the doc. */
export function historyFor(doc: Y.Doc): UndoHistory {
  let history = histories.get(doc);
  if (!history) {
    history = new UndoHistory(doc);
    histories.set(doc, history);
  }
  return history;
}
