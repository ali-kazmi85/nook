import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

/** Something attached to a doc for as long as the board is open (the IndexedDB cache). */
export interface DocAttachment {
  destroy(): unknown;
}

/**
 * Attaches to a doc; resolves to null when it can't (e.g. IndexedDB is unavailable).
 * With `replacing`, the doc replaces what the previous attachment held (null when it
 * never attached) instead of merging with it.
 */
export type AttachToDoc<A extends DocAttachment> = (
  doc: Y.Doc,
  replacing?: { previous: A | null },
) => Promise<A | null>;

/** An open board: its document, and this participant's presence on it (PRD 4.4). */
export interface BoardDoc {
  doc: Y.Doc;
  /** Ephemeral presence, never persisted. Destroyed with the doc. */
  awareness: Awareness;
}

function boardDocFor(doc: Y.Doc): BoardDoc {
  return { doc, awareness: new Awareness(doc) };
}

/** A doc attached: what it is attached to so far, and what closes it all. */
interface Attached<A> {
  attachment(): A | null;
  /** What this attachment was to replace, if it replaces one. */
  replacing: { previous: A | null } | undefined;
  close(): void;
}

/**
 * Owns a board's Y.Doc, its Awareness and whatever is attached to the doc, shaped for
 * `useSyncExternalStore`: subscribing opens them, unsubscribing destroys them all.
 * Opening again after a close (React StrictMode remounts) starts a fresh doc.
 * Nothing is created until first read: an Awareness starts a timer, and a session
 * React builds and throws away (StrictMode's second `useState` initializer call) is
 * never subscribed, so it could never stop one.
 */
export class BoardDocSession<A extends DocAttachment> {
  private current: BoardDoc | null = null;
  /** While subscribed: the current doc's attachment, and who hears of a new doc. */
  private open: { attached: Attached<A>; onChange(): void } | null = null;

  constructor(private readonly attach: AttachToDoc<A>) {}

  readonly getSnapshot = (): BoardDoc => (this.current ??= boardDocFor(new Y.Doc()));

  readonly subscribe = (onChange: () => void): (() => void) => {
    if (this.getSnapshot().doc.isDestroyed) {
      this.current = boardDocFor(new Y.Doc());
      onChange();
    }
    const opened = { attached: this.attachTo(this.getSnapshot()), onChange };
    this.open = opened;
    return () => {
      opened.attached.close();
      if (this.open === opened) this.open = null;
    };
  };

  /**
   * Swaps `doc` in for the board's doc (issue 148): the old doc, its awareness and its
   * attachment are destroyed, and `doc` replaces what that attachment held (the cached
   * copy), so the old doc can't come back from it. Not while closed: `doc` is destroyed.
   */
  readonly replace = (doc: Y.Doc): void => {
    const open = this.open;
    if (!open) {
      doc.destroy();
      return;
    }
    // An attachment still pending, or that failed, never replaced its own predecessor:
    // this one must, or what that held could come back on a reload.
    const previous = open.attached.attachment() ?? open.attached.replacing?.previous ?? null;
    open.attached.close();
    this.current = boardDocFor(doc);
    open.attached = this.attachTo(this.current, { previous });
    open.onChange();
  };

  /** Attaches to `board`'s doc. Closing destroys the doc, its awareness and attachment. */
  private attachTo({ doc, awareness }: BoardDoc, replacing?: { previous: A | null }): Attached<A> {
    let attachment: A | null = null;
    let open = true;
    this.attach(doc, replacing).then(
      (attached) => {
        if (open) attachment = attached;
        else attached?.destroy();
      },
      // Without the cache the board still works, in memory only.
      () => undefined,
    );
    return {
      attachment: () => attachment,
      replacing,
      close: () => {
        open = false;
        attachment?.destroy();
        awareness.destroy();
        doc.destroy();
      },
    };
  }
}
