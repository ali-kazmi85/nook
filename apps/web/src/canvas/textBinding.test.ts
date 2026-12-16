import { createObject, getObjectText, MAX_TEXT_LENGTH } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { mapIndex, TextBinding, type TextField } from './textBinding';

class FakeField implements TextField {
  value = '';
  selectionStart = 0;
  selectionEnd = 0;
  setSelectionRange(start: number, end: number) {
    this.selectionStart = Math.min(start, this.value.length);
    this.selectionEnd = Math.min(end, this.value.length);
  }
  /** What a browser does when the user types `text` at the caret. */
  type(text: string) {
    const { selectionStart: start, selectionEnd: end } = this;
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
  }
}

function setup(initial = '') {
  const doc = new Y.Doc();
  const id = createObject(doc, {
    type: 'sticky',
    x: 0,
    y: 0,
    w: 200,
    h: 200,
    rotation: 0,
    text: initial,
    color: 'butter',
    fontSize: 16,
  });
  const text = getObjectText(doc, id);
  if (!text) throw new Error('no text');
  const field = new FakeField();
  const binding = new TextBinding(doc, id, field);
  field.setSelectionRange(field.value.length, field.value.length);
  /** An edit from elsewhere (a peer, or undo). */
  const remote = (edit: (text: Y.Text) => void) => doc.transact(() => edit(text), 'remote');
  return { doc, text, field, binding, remote };
}

describe('mapIndex', () => {
  it('shifts past inserts and deletes before the index', () => {
    expect(mapIndex(5, [{ insert: 'ab' }])).toBe(7);
    expect(mapIndex(5, [{ retain: 1 }, { delete: 2 }])).toBe(3);
  });

  it('ignores changes after the index and keeps a caret left of an insert at it', () => {
    expect(mapIndex(2, [{ retain: 2 }, { insert: 'x' }])).toBe(2);
    expect(mapIndex(2, [{ retain: 3 }, { delete: 1 }])).toBe(2);
  });

  it('collapses into a deleted range', () => {
    expect(mapIndex(4, [{ retain: 2 }, { delete: 5 }])).toBe(2);
  });
});

describe('TextBinding', () => {
  it('starts with the Y.Text in the field', () => {
    expect(setup('hello').field.value).toBe('hello');
  });

  it('turns typing into Y.Text edits', () => {
    const { field, binding, text } = setup('hello');
    field.type(' world');
    binding.input();
    expect(text.toString()).toBe('hello world');
    field.setSelectionRange(0, 5);
    field.type('Hi');
    binding.input();
    expect(text.toString()).toBe('Hi world');
  });

  it('shows outside changes and keeps the caret in place', () => {
    const { field, remote } = setup('hello world');
    field.setSelectionRange(6, 6);
    remote((text) => text.insert(0, '>> '));
    expect(field.value).toBe('>> hello world');
    expect(field.selectionStart).toBe(9);
    remote((text) => text.delete(11, 3));
    expect(field.value).toBe('>> hello wo');
    expect(field.selectionStart).toBe(9);
  });

  it('holds outside changes back during a composition, then merges both', () => {
    const { field, binding, text, remote } = setup('ab');
    binding.compositionStart();
    field.type('に');
    binding.input();
    remote((t) => t.insert(0, 'X'));
    // The field is untouched while composing.
    expect(field.value).toBe('abに');
    field.value = 'abにほ';
    field.setSelectionRange(4, 4);
    binding.input();
    field.value = 'ab日本';
    field.setSelectionRange(4, 4);
    binding.input();
    binding.compositionEnd();
    expect(text.toString()).toBe('Xab日本');
    expect(field.value).toBe('Xab日本');
    expect(field.selectionStart).toBe(5);
  });

  it('pushes composition input straight through when nothing else changed', () => {
    const { field, binding, text } = setup('');
    binding.compositionStart();
    field.type('ni');
    binding.input();
    expect(text.toString()).toBe('ni');
    field.value = '';
    field.type('に');
    binding.input();
    binding.compositionEnd();
    expect(text.toString()).toBe('に');
  });

  it('shows the stored text when the length limit cuts a paste', () => {
    const { field, binding, text } = setup('ab');
    field.type('x'.repeat(MAX_TEXT_LENGTH));
    binding.input();
    expect(text.length).toBe(MAX_TEXT_LENGTH);
    expect(field.value).toBe(text.toString());
  });

  it('waits for a composition to end before showing a cut at the length limit', () => {
    const { field, binding, text } = setup('a'.repeat(MAX_TEXT_LENGTH - 1) + 'Z');
    field.setSelectionRange(1, 1);
    binding.compositionStart();
    field.type('にほ');
    binding.input();
    // Nothing fits, and the field (with the IME's text) is left alone.
    expect(text.length).toBe(MAX_TEXT_LENGTH);
    expect(field.value).toContain('にほ');
    // The IME replaces its text: the stored text keeps every character it had.
    field.value = field.value.replace('にほ', '日本');
    binding.input();
    expect(text.toString()).toBe('a'.repeat(MAX_TEXT_LENGTH - 1) + 'Z');
    binding.compositionEnd();
    expect(field.value).toBe(text.toString());
  });

  it('stops observing once destroyed', () => {
    const { field, binding, remote } = setup('a');
    binding.destroy();
    remote((text) => text.insert(0, 'b'));
    expect(field.value).toBe('a');
  });
});
