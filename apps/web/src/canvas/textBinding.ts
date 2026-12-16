import { diffText, editObjectText, getObjectText, type TextEdit } from '@nook/shared';
import type * as Y from 'yjs';

/** A Y.Text change as Yjs reports it. */
type Delta = Y.YTextEvent['delta'];

/** The parts of a textarea the binding reads and writes. */
export interface TextField {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  setSelectionRange(start: number, end: number): void;
}

const opLength = (insert: unknown) => (typeof insert === 'string' ? insert.length : 1);

/**
 * Where a position in the text before a change ends up after it. Text inserted at the
 * position itself lands after it, so a caret stays left of someone else's insert.
 */
export function mapIndex(index: number, delta: Delta): number {
  let old = 0;
  let result = index;
  for (const op of delta) {
    if (old >= index) break;
    if (op.retain !== undefined) old += op.retain;
    else if (op.insert !== undefined) result += opLength(op.insert);
    else if (op.delete !== undefined) {
      result -= Math.min(op.delete, index - old);
      old += op.delete;
    }
  }
  return result;
}

function mapThrough(index: number, deltas: readonly Delta[]): number {
  return deltas.reduce((position, delta) => mapIndex(position, delta), index);
}

/**
 * Two-way binding between a textarea and an object's Y.Text. Typing becomes minimal
 * Y.Text edits (one transaction each, through the shared helper); changes from
 * elsewhere (peers, undo) update the field and keep the caret where it was.
 *
 * IME safety: while a composition is open, outside changes are held back, since
 * rewriting the field would cancel the composition. If any arrived, the composed
 * text is applied once the composition ends, moved past the held-back changes.
 */
export class TextBinding {
  private readonly text: Y.Text;
  /** The field's value at the last point it and the Y.Text agreed. */
  private shadow: string;
  private composing = false;
  private held: Delta[] = [];
  private pushing = false;

  constructor(
    private readonly doc: Y.Doc,
    private readonly id: string,
    private readonly field: TextField,
  ) {
    const text = getObjectText(doc, id);
    if (!text) throw new Error(`Object ${id} has no text`);
    this.text = text;
    this.shadow = text.toString();
    field.value = this.shadow;
    text.observe(this.onChange);
  }

  destroy(): void {
    this.text.unobserve(this.onChange);
  }

  /** Call after every `input` event. */
  input(): void {
    if (this.composing && this.held.length > 0) return;
    this.push(diffText(this.shadow, this.field.value));
    if (this.text.length === this.shadow.length) return;
    // The length limit cut the insert. Rewriting the field would cancel an open
    // composition, so until it ends only the baseline follows what was stored: later
    // input is diffed against the stored text, and compositionEnd shows it.
    if (this.composing) this.shadow = this.text.toString();
    else this.pull(null);
  }

  compositionStart(): void {
    this.composing = true;
  }

  compositionEnd(): void {
    this.composing = false;
    if (this.held.length === 0) {
      this.input();
      return;
    }
    const edit = diffText(this.shadow, this.field.value);
    let selection = {
      start: mapThrough(this.field.selectionStart, this.held),
      end: mapThrough(this.field.selectionEnd, this.held),
    };
    if (edit) {
      const start = mapThrough(edit.index, this.held);
      const end = mapThrough(edit.index + edit.remove, this.held);
      this.push({ index: start, remove: Math.max(end - start, 0), insert: edit.insert });
      const caret = start + edit.insert.length;
      selection = { start: caret, end: caret };
    }
    this.held = [];
    this.pull(selection);
  }

  private push(edit: TextEdit | null): void {
    this.shadow = this.field.value;
    if (!edit) return;
    this.pushing = true;
    try {
      editObjectText(this.doc, this.id, edit);
    } finally {
      this.pushing = false;
    }
  }

  /** Copies the Y.Text into the field, with the given selection or the mapped current one. */
  private pull(selection: { start: number; end: number } | null, delta?: Delta): void {
    const value = this.text.toString();
    const { selectionStart, selectionEnd } = this.field;
    const next = selection ?? {
      start: delta ? mapIndex(selectionStart, delta) : Math.min(selectionStart, value.length),
      end: delta ? mapIndex(selectionEnd, delta) : Math.min(selectionEnd, value.length),
    };
    this.shadow = value;
    if (this.field.value !== value) this.field.value = value;
    this.field.setSelectionRange(next.start, next.end);
  }

  private readonly onChange = (event: Y.YTextEvent): void => {
    if (this.pushing) return;
    if (this.composing) {
      this.held.push(event.delta);
      return;
    }
    this.pull(null, event.delta);
  };
}
