import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MAX_TEXT_LENGTH } from './limits';
import { createObject } from './objects';
import { getObject, LOCAL_ORIGIN } from './read';
import { newObjects } from './testFixtures';
import { diffText, editObjectText, type TextEdit } from './text';

function apply(before: string, edit: TextEdit | null): string {
  if (!edit) return before;
  return before.slice(0, edit.index) + edit.insert + before.slice(edit.index + edit.remove);
}

describe('diffText', () => {
  it('returns null for equal strings', () => {
    expect(diffText('same', 'same')).toBeNull();
  });

  it.each([
    ['', 'a', { index: 0, remove: 0, insert: 'a' }],
    ['abc', 'abXc', { index: 2, remove: 0, insert: 'X' }],
    ['abc', 'ac', { index: 1, remove: 1, insert: '' }],
    ['hello world', 'hello there', { index: 6, remove: 5, insert: 'there' }],
    ['aaa', 'aaaa', { index: 3, remove: 0, insert: 'a' }],
    ['abc', '', { index: 0, remove: 3, insert: '' }],
  ])('%j → %j is one minimal edit', (before, after, edit) => {
    expect(diffText(before, after)).toEqual(edit);
    expect(apply(before, diffText(before, after))).toBe(after);
  });

  it('never splits a surrogate pair', () => {
    // 😀 and 😃 share their high surrogate; 🙂 and 😂 can share the low one.
    for (const [before, after] of [
      ['a😀b', 'a😃b'],
      ['😀', '😃'],
      ['x🙂', 'x😂'],
      // D83D DE00 vs D83C DE00: only the low surrogate is shared.
      ['😀', '🈀'],
      ['a😀b', 'a🈀b'],
    ] as const) {
      const edit = diffText(before, after);
      expect(apply(before, edit)).toBe(after);
      expect(edit?.insert).toMatch(/^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\uD800-\uDFFF])*$/u);
    }
  });
});

describe('editObjectText', () => {
  it('applies the edit to the Y.Text with LOCAL_ORIGIN in one transaction', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, { ...newObjects.sticky, text: 'hello world' });
    const origins: unknown[] = [];
    doc.on('afterTransaction', (transaction) => origins.push(transaction.origin));
    expect(editObjectText(doc, id, { index: 6, remove: 5, insert: 'there' })).toBe(true);
    expect(getObject(doc, id)).toMatchObject({ text: 'hello there' });
    expect(origins).toEqual([LOCAL_ORIGIN]);
  });

  it('cuts inserted text at the length limit', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, { ...newObjects.sticky, text: 'ab' });
    editObjectText(doc, id, { index: 1, remove: 0, insert: 'x'.repeat(MAX_TEXT_LENGTH) });
    const text = getObject(doc, id);
    expect(text?.type === 'sticky' && text.text.length).toBe(MAX_TEXT_LENGTH);
    expect(text).toMatchObject({ text: expect.stringMatching(/^ax+b$/) });
  });

  it('never cuts a surrogate pair in half at the length limit', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, { ...newObjects.sticky, text: 'x'.repeat(MAX_TEXT_LENGTH - 1) });
    editObjectText(doc, id, { index: MAX_TEXT_LENGTH - 1, remove: 0, insert: '😀' });
    expect(getObject(doc, id)).toMatchObject({ text: 'x'.repeat(MAX_TEXT_LENGTH - 1) });
    // A doc rebuilt from the update (a peer, the server, IndexedDB) reads the same.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    expect(getObject(copy, id)).toEqual(getObject(doc, id));
  });

  it('clamps out-of-range edits and ignores objects without text', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, { ...newObjects.sticky, text: 'abc' });
    editObjectText(doc, id, { index: 10, remove: 5, insert: '!' });
    expect(getObject(doc, id)).toMatchObject({ text: 'abc!' });
    const line = createObject(doc, newObjects.line);
    expect(editObjectText(doc, line, { index: 0, remove: 0, insert: 'x' })).toBe(false);
    expect(editObjectText(doc, 'missing', { index: 0, remove: 0, insert: 'x' })).toBe(false);
  });
});
