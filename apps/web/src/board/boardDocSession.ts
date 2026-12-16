import * as Y from 'yjs';

/** Something attached to a doc for as long as the board is open (the IndexedDB cache). */
export interface DocAttachment {
  destroy(): unknown;
}

/** Attaches to a doc; resolves to null when it can't (e.g. IndexedDB is unavailable). */
export type AttachToDoc = (doc: Y.Doc) => Promise<DocAttachment | null>;

/**
 * Owns a board's Y.Doc and whatever is attached to it, shaped for
 * `useSyncExternalStore`: subscribing opens them, unsubscribing destroys both.
 * Opening again after a close (React StrictMode remounts) starts a fresh doc.
 */
export class BoardDocSession {
  private doc = new Y.Doc();

  constructor(private readonly attach: AttachToDoc) {}

  readonly getSnapshot = (): Y.Doc => this.doc;

  readonly subscribe = (onChange: () => void): (() => void) => {
    if (this.doc.isDestroyed) {
      this.doc = new Y.Doc();
      onChange();
    }
    const doc = this.doc;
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
      doc.destroy();
    };
  };
}
