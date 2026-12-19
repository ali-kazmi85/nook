import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

/** Something attached to a doc for as long as the board is open (the IndexedDB cache). */
export interface DocAttachment {
  destroy(): unknown;
}

/**
 * Attaches to a doc; resolves to null when it can't (e.g. IndexedDB is unavailable).
 * With `replace`, the doc replaces what was attached before instead of merging with it.
 */
export type AttachToDoc = (doc: Y.Doc, replace: boolean) => Promise<DocAttachment | null>;

/** An open board: its document, and this participant's presence on it (PRD 4.4). */
export interface BoardDoc {
  doc: Y.Doc;
  /** Ephemeral presence, never persisted. Destroyed with the doc. */
  awareness: Awareness;
}

function boardDocFor(doc: Y.Doc): BoardDoc {
  return { doc, awareness: new Awareness(doc) };
}

/**
 * Owns a board's Y.Doc, its Awareness and whatever is attached to the doc, shaped for
 * `useSyncExternalStore`: subscribing opens them, unsubscribing destroys them all.
 * Opening again after a close (React StrictMode remounts) starts a fresh doc.
 * Nothing is created until first read: an Awareness starts a timer, and a session
 * React builds and throws away (StrictMode's second `useState` initializer call) is
 * never subscribed, so it could never stop one.
 */
export class BoardDocSession {
  private current: BoardDoc | null = null;
  /** While subscribed: closes the current doc, and tells the subscriber of a new one. */
  private open: { close(): void; onChange(): void } | null = null;

  constructor(private readonly attach: AttachToDoc) {}

  readonly getSnapshot = (): BoardDoc => (this.current ??= boardDocFor(new Y.Doc()));

  readonly subscribe = (onChange: () => void): (() => void) => {
    if (this.getSnapshot().doc.isDestroyed) {
      this.current = boardDocFor(new Y.Doc());
      onChange();
    }
    const opened = { close: this.attachTo(this.getSnapshot(), false), onChange };
    this.open = opened;
    return () => {
      opened.close();
      if (this.open === opened) this.open = null;
    };
  };

  /**
   * Swaps `doc` in for the board's doc (issue 148): the old doc, its awareness and its
   * attachment are destroyed, and `doc` replaces what the attachment held (the cached
   * copy), so the old doc can't come back from it. Not while closed: `doc` is destroyed.
   */
  readonly replace = (doc: Y.Doc): void => {
    const open = this.open;
    if (!open) {
      doc.destroy();
      return;
    }
    open.close();
    this.current = boardDocFor(doc);
    open.close = this.attachTo(this.current, true);
    open.onChange();
  };

  /** Attaches to `board`'s doc; returns what destroys the doc, its awareness and attachment. */
  private attachTo({ doc, awareness }: BoardDoc, replace: boolean): () => void {
    let attachment: DocAttachment | null = null;
    let open = true;
    this.attach(doc, replace).then(
      (attached) => {
        if (open) attachment = attached;
        else attached?.destroy();
      },
      // Without the cache the board still works, in memory only.
      () => undefined,
    );
    return () => {
      open = false;
      attachment?.destroy();
      awareness.destroy();
      doc.destroy();
    };
  }
}
