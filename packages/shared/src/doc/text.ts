import type * as Y from 'yjs';
import { MAX_TEXT_LENGTH } from './limits';
import { getObjectText, LOCAL_ORIGIN } from './read';

/** One contiguous replacement in a string: remove `remove` chars at `index`, then insert. */
export interface TextEdit {
  index: number;
  remove: number;
  insert: string;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * The smallest single edit that turns `before` into `after` (common prefix and suffix
 * kept). Indexes are UTF-16 code units like Y.Text's; the edit never splits a
 * surrogate pair. Returns null when the strings are equal.
 */
export function diffText(before: string, after: string): TextEdit | null {
  if (before === after) return null;
  const limit = Math.min(before.length, after.length);
  let start = 0;
  while (start < limit && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  if (start > 0 && isHighSurrogate(before.charCodeAt(start - 1))) start--;
  let end = 0;
  while (
    end < limit - start &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  ) {
    end++;
  }
  if (end > 0 && isLowSurrogate(before.charCodeAt(before.length - end))) end--;
  return {
    index: start,
    remove: before.length - start - end,
    insert: after.slice(start, after.length - end),
  };
}

/**
 * Applies an edit to the Y.Text of a sticky, text or shape label, in one transaction.
 * Inserted text is cut so the whole stays within `MAX_TEXT_LENGTH`. Returns false if
 * the object has no text.
 */
export function editObjectText(
  doc: Y.Doc,
  id: string,
  edit: TextEdit,
  origin: unknown = LOCAL_ORIGIN,
): boolean {
  const text = getObjectText(doc, id);
  if (!text) return false;
  const index = Math.min(Math.max(edit.index, 0), text.length);
  const remove = Math.min(Math.max(edit.remove, 0), text.length - index);
  const room = MAX_TEXT_LENGTH - (text.length - remove);
  let keep = Math.min(Math.max(room, 0), edit.insert.length);
  // Never keep half of a surrogate pair: a lone surrogate doesn't survive encoding.
  if (keep < edit.insert.length && keep > 0 && isHighSurrogate(edit.insert.charCodeAt(keep - 1))) {
    keep--;
  }
  const insert = edit.insert.slice(0, keep);
  if (remove === 0 && insert === '') return true;
  doc.transact(() => {
    if (remove > 0) text.delete(index, remove);
    if (insert !== '') text.insert(index, insert);
  }, origin);
  return true;
}
