import { createObject, getObjectsSorted, getObjectText, LOCAL_ORIGIN } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { testToolContext } from '@/test/toolContext';
import { TEXT_LINE_HEIGHT } from '@/canvas/textMetrics';
import { discardIfEmpty, newText, TEXT_FONT_SIZE, TEXT_WIDTH, textPointerUp } from './text';
import type { ToolPointerEvent } from './tools';

const at = (x: number, y: number): ToolPointerEvent => ({
  pointerId: 1,
  button: 0,
  screen: { x, y },
  world: { x, y },
  shiftKey: false,
  zoom: 1,
  pressure: null,
});

describe('newText', () => {
  it('is an empty one-line ink text box starting at the point, its line centred on it', () => {
    const line = TEXT_FONT_SIZE * TEXT_LINE_HEIGHT;
    expect(newText({ x: 100, y: 200 })).toEqual({
      type: 'text',
      x: 100,
      y: 200 - line / 2,
      w: TEXT_WIDTH,
      h: line,
      rotation: 0,
      text: '',
      color: 'ink',
      fontSize: 16,
    });
  });
});

describe('textPointerUp', () => {
  it('adds a text box, opens it for typing and goes back to select', () => {
    const { doc, ctx, state } = testToolContext();
    textPointerUp(at(300, 200), ctx);
    const [text] = getObjectsSorted(doc);
    expect(text).toMatchObject({ type: 'text', x: 300, text: '' });
    expect(state.edited).toEqual([text?.id]);
    expect(state.tools).toEqual(['select']);
  });

  it('opens the text box under the pointer instead of adding one', () => {
    const { doc, ctx, state } = testToolContext();
    const id = createObject(doc, { ...newText({ x: 0, y: 0 }), text: 'Hi' });
    textPointerUp(at(10, 0), ctx);
    expect(getObjectsSorted(doc)).toHaveLength(1);
    expect(state.edited).toEqual([id]);
  });
});

describe('discardIfEmpty', () => {
  it('removes a text box with no visible text, with LOCAL_ORIGIN', () => {
    const { doc } = testToolContext();
    const id = createObject(doc, { ...newText({ x: 0, y: 0 }), text: ' \n ' });
    const origins: unknown[] = [];
    doc.on('afterTransaction', (transaction) => origins.push(transaction.origin));
    expect(discardIfEmpty(doc, id)).toBe(true);
    expect(getObjectsSorted(doc)).toEqual([]);
    expect(origins).toEqual([LOCAL_ORIGIN]);
  });

  it('keeps text boxes with text, and other objects even when empty', () => {
    const { doc } = testToolContext();
    const text = createObject(doc, newText({ x: 0, y: 0 }));
    getObjectText(doc, text)?.insert(0, 'Hello');
    const note = createObject(doc, {
      type: 'sticky',
      x: 0,
      y: 0,
      w: 200,
      h: 200,
      rotation: 0,
      text: '',
      color: 'butter',
      fontSize: 16,
    });
    expect(discardIfEmpty(doc, text)).toBe(false);
    expect(discardIfEmpty(doc, note)).toBe(false);
    expect(discardIfEmpty(doc, 'missing')).toBe(false);
    expect(getObjectsSorted(doc)).toHaveLength(2);
  });
});
