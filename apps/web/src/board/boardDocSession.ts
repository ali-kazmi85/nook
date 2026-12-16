import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

/** Something attached to a doc for as long as the board is open (the IndexedDB cache). */
export interface DocAttachment {
  destroy(): unknown;
}

/** Attaches to a doc; resolves to null when it can't (e.g. IndexedDB is unavailable). */
export type AttachToDoc = (doc: Y.Doc) => Promise<DocAttachment | null>;

/** An open board: its document, and this participant's presence on it (PRD 4.4). */
export interface BoardDoc {
  doc: Y.Doc;
  /** Ephemeral presence, never persisted. Destroyed with the doc. */
  awareness: Awareness;
}

function openBoardDoc(): BoardDoc {
  const doc = new Y.Doc();
  return { doc, awareness: new Awareness(doc) };
}

/**
 * Owns a board's Y.Doc, its Awareness and whatever is attached to the doc, shaped for
 * `useSyncExternalStore`: subscribing opens them, unsubscribing destroys them all.
 * Opening again after a close (React StrictMode remounts) starts a fresh doc.
 */
export class BoardDocSession {
  private current = openBoardDoc();

  constructor(private readonly attach: AttachToDoc) {}

  readonly getSnapshot = (): BoardDoc => this.current;

  readonly subscribe = (onChange: () => void): (() => void) => {
    if (this.current.doc.isDestroyed) {
      this.current = openBoardDoc();
      onChange();
    }
    const { doc, awareness } = this.current;
    let attachment: DocAttachment | null = null;
    let open = true;
    this.attach(doc).then(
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
  };
}
