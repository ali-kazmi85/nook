import { getObjectsMap, LOCAL_ORIGIN } from '@nook/shared';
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

  constructor(
    doc: Y.Doc,
    /** Shorter in tests: Yjs keeps its own reference to `Date.now`, which fake timers can’t replace. */
    private readonly captureTimeout = CAPTURE_TIMEOUT,
  ) {
    this.manager = new Y.UndoManager(getObjectsMap(doc), {
      trackedOrigins: new Set([LOCAL_ORIGIN]),
      captureTimeout,
    });
    this.manager.on('stack-item-added', ({ stackItem }) => {
      stackItem.meta.set(SELECTION_META, this.selection?.get() ?? []);
      this.changed();
    });
    this.manager.on('stack-item-popped', ({ stackItem }) => {
      const ids = stackItem.meta.get(SELECTION_META) as readonly string[] | undefined;
      if (ids) this.selection?.restore(ids);
      this.changed();
    });
    this.manager.on('stack-cleared', () => this.changed());
  }

  /** Undoes this participant's last step. Does nothing while a step is open. */
  undo(): boolean {
    return this.depth === 0 && this.manager.undo() !== null;
  }

  redo(): boolean {
    return this.depth === 0 && this.manager.redo() !== null;
  }

  /** Starts a step that everything joins until the matching `endStep`. Nests. */
  beginStep(): void {
    if (this.depth === 0) this.manager.stopCapturing();
    this.hold();
  }

  endStep(): void {
    if (this.depth === 0) return;
    this.depth -= 1;
    if (this.depth > 0) return;
    this.manager.captureTimeout = this.captureTimeout;
    this.manager.stopCapturing();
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
   * A text box was just added and opened for typing: the step that added it stays open
   * while it is edited, so adding and typing undo together.
   */
  beginDraft(id: string): void {
    this.hold();
    this.draft = { id, step: this.manager.undoStack.at(-1) };
  }

  /**
   * Editing the draft ended. A discarded draft left no trace on the board, so its step
   * (add, typing and removal) leaves the history too, instead of an undo that does nothing.
   */
  endDraft(id: string, discarded: boolean): void {
    if (this.draft?.id !== id) return;
    const { step } = this.draft;
    this.draft = null;
    this.endStep();
    if (discarded && step !== undefined && this.manager.undoStack.at(-1) === step) {
      this.manager.undoStack.pop();
      this.changed();
    }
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

  private hold(): void {
    this.depth += 1;
    this.manager.captureTimeout = Number.POSITIVE_INFINITY;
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
