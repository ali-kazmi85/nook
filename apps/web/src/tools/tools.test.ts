import { createObject, getObjectsSorted } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { testToolContext } from '@/test/toolContext';
import { createNote } from './sticky';
import { DEFAULT_TOOL, toolById, TOOLS, type ToolPointerEvent } from './tools';

describe('TOOLS', () => {
  it('lists the rail tools in design order', () => {
    expect(TOOLS.map(({ id }) => id)).toEqual([
      'select',
      'hand',
      'pen',
      'eraser',
      'text',
      'sticky',
      'rectangle',
      'arrow',
    ]);
  });

  it('gives every tool a unique single-letter shortcut and a cursor', () => {
    const shortcuts = TOOLS.map(({ shortcut }) => shortcut);
    expect(new Set(shortcuts).size).toBe(TOOLS.length);
    for (const tool of TOOLS) {
      expect(tool.shortcut).toMatch(/^[A-Z]$/);
      expect(tool.cursor).not.toBe('');
    }
  });

  it('uses a grab cursor for the hand tool and starts on select', () => {
    expect(toolById('hand').cursor).toBe('grab');
    expect(DEFAULT_TOOL).toBe('select');
  });
});

describe('tool handlers', () => {
  function context(doc = new Y.Doc()) {
    const { ctx, state } = testToolContext(doc);
    return { doc, ctx, edited: state.edited, tools: state.tools };
  }

  const at = (x: number, y: number, button = 0): ToolPointerEvent => ({
    pointerId: 1,
    button,
    screen: { x, y },
    world: { x, y },
    shiftKey: false,
    zoom: 1,
    pressure: null,
  });

  it('sticky: a click adds a note there, opens it for editing and returns to select', () => {
    const { doc, ctx, edited, tools } = context();
    toolById('sticky').onPointerUp?.(at(500, 300), ctx);
    const [note] = getObjectsSorted(doc);
    expect(note).toMatchObject({ type: 'sticky', x: 400, y: 200, w: 200, h: 200 });
    expect(edited).toEqual([note?.id]);
    expect(tools).toEqual(['select']);
  });

  it('sticky: ignores buttons other than the primary one', () => {
    const { doc, ctx } = context();
    toolById('sticky').onPointerUp?.(at(500, 300, 2), ctx);
    expect(getObjectsSorted(doc)).toEqual([]);
  });

  it('select: double-click on empty canvas adds a note and edits it', () => {
    const { doc, ctx, edited } = context();
    toolById('select').onDoubleClick?.(at(100, 100), ctx);
    const [note] = getObjectsSorted(doc);
    expect(note).toMatchObject({ type: 'sticky', x: 0, y: 0 });
    expect(edited).toEqual([note?.id]);
  });

  it('select: double-click on a note edits it without adding another', () => {
    const { doc, ctx, edited } = context();
    const id = createNote(doc, { x: 100, y: 100 });
    toolById('select').onDoubleClick?.(at(120, 90), ctx);
    expect(getObjectsSorted(doc)).toHaveLength(1);
    expect(edited).toEqual([id]);
  });

  it('select: double-click on a shape or text box edits its text', () => {
    const { doc, ctx, edited } = context();
    const rect = createObject(doc, {
      type: 'rect',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      rotation: 0,
      text: '',
      color: 'ink',
      dashed: false,
    });
    const text = createObject(doc, {
      type: 'text',
      x: 300,
      y: 0,
      w: 100,
      h: 20,
      rotation: 0,
      text: 'Hi',
      color: 'ink',
      fontSize: 16,
    });
    toolById('select').onDoubleClick?.(at(50, 50), ctx);
    toolById('select').onDoubleClick?.(at(310, 10), ctx);
    expect(getObjectsSorted(doc)).toHaveLength(2);
    expect(edited).toEqual([rect, text]);
  });

  it('select: double-click on an arrow does nothing', () => {
    const { doc, ctx, edited } = context();
    createObject(doc, {
      type: 'arrow',
      x: 0,
      y: 50,
      rotation: 0,
      points: [0, 0, 100, 0],
      color: 'ink',
      dashed: false,
      startArrowhead: false,
      endArrowhead: true,
    });
    toolById('select').onDoubleClick?.(at(50, 50), ctx);
    expect(getObjectsSorted(doc)).toHaveLength(1);
    expect(edited).toEqual([]);
  });

  it('text: ignores buttons other than the primary one', () => {
    const { doc, ctx } = context();
    toolById('text').onPointerUp?.(at(500, 300, 2), ctx);
    expect(getObjectsSorted(doc)).toEqual([]);
  });
});
