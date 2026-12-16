import {
  BoardDocError,
  createObject,
  getObjectsMap,
  getObjectsSorted,
  MAX_OBJECTS,
} from '@nook/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { testToolContext } from '@/test/toolContext';
import { createShapeHandlers, MIN_SHAPE_SIDE, SHAPE_SIZE, shapeAt, shapeBetween } from './shape';
import type { ToolPointerEvent } from './tools';

const at = (x: number, y: number, shiftKey = false): ToolPointerEvent => ({
  pointerId: 1,
  button: 0,
  screen: { x, y },
  world: { x, y },
  shiftKey,
  zoom: 1,
  pressure: null,
});

describe('shapeBetween', () => {
  it('spans the drag in any direction', () => {
    expect(shapeBetween({ x: 100, y: 50 }, { x: 300, y: 130 }, false)).toMatchObject({
      type: 'rect',
      x: 100,
      y: 50,
      w: 200,
      h: 80,
    });
    expect(shapeBetween({ x: 300, y: 130 }, { x: 100, y: 50 }, false)).toMatchObject({
      x: 100,
      y: 50,
      w: 200,
      h: 80,
    });
  });

  it('makes a square from the longer side with shift, growing towards the pointer', () => {
    expect(shapeBetween({ x: 100, y: 100 }, { x: 40, y: 130 }, true)).toMatchObject({
      x: 40,
      y: 100,
      w: 60,
      h: 60,
    });
  });

  it('is an empty 2px-ink rect, never thinner than the minimum side', () => {
    expect(shapeBetween({ x: 0, y: 0 }, { x: 100, y: 0 }, false)).toEqual({
      type: 'rect',
      x: 0,
      y: 0,
      w: 100,
      h: MIN_SHAPE_SIDE,
      rotation: 0,
      text: '',
      color: 'ink',
      dashed: false,
    });
  });
});

describe('shapeAt', () => {
  it('centres a Landing-sized box on the point', () => {
    expect(shapeAt({ x: 500, y: 300 })).toMatchObject({
      x: 500 - SHAPE_SIZE.w / 2,
      y: 300 - SHAPE_SIZE.h / 2,
      w: 210,
      h: 76,
    });
  });
});

describe('rectangle tool handlers', () => {
  it('shows a draft while dragging, then creates, selects and goes back to select', () => {
    const { doc, ctx, state } = testToolContext();
    const tool = createShapeHandlers();
    tool.onPointerDown(at(100, 100), ctx);
    tool.onPointerMove(at(101, 101), ctx);
    expect(state.shapeDraft).toBeNull();
    tool.onPointerMove(at(200, 150), ctx);
    expect(state.shapeDraft).toMatchObject({ type: 'rect', w: 100, h: 50 });
    tool.onPointerUp(at(260, 160, true), ctx);
    const [shape] = getObjectsSorted(doc);
    expect(shape).toMatchObject({ type: 'rect', x: 100, y: 100, w: 160, h: 160 });
    expect(state.shapeDraft).toBeNull();
    expect(state.selection).toEqual([shape?.id]);
    expect(state.tools).toEqual(['select']);
  });

  it('creates a default box on a click', () => {
    const { doc, ctx } = testToolContext();
    const tool = createShapeHandlers();
    tool.onPointerDown(at(400, 300), ctx);
    tool.onPointerUp(at(401, 300), ctx);
    expect(getObjectsSorted(doc)).toMatchObject([{ type: 'rect', w: 210, h: 76 }]);
  });

  it('still creates when a drag is released off the canvas, but not when cancelled', () => {
    const released = testToolContext();
    const tool = createShapeHandlers();
    tool.onPointerDown(at(0, 0), released.ctx);
    tool.onPointerMove(at(80, 40), released.ctx);
    tool.onPointerCancel(at(90, 50), released.ctx, true);
    expect(getObjectsSorted(released.doc)).toMatchObject([{ w: 90, h: 50 }]);

    const cancelled = testToolContext();
    tool.onPointerDown(at(0, 0), cancelled.ctx);
    tool.onPointerMove(at(80, 40), cancelled.ctx);
    tool.onPointerCancel(at(90, 50), cancelled.ctx, false);
    expect(getObjectsSorted(cancelled.doc)).toEqual([]);
    expect(cancelled.state.shapeDraft).toBeNull();
    expect(cancelled.state.tools).toEqual([]);

    const clickOff = testToolContext();
    tool.onPointerDown(at(0, 0), clickOff.ctx);
    tool.onPointerCancel(at(0, 0), clickOff.ctx, true);
    expect(getObjectsSorted(clickOff.doc)).toEqual([]);
  });

  it('clears the draft and stays on the tool when the board is full', () => {
    const doc = new Y.Doc();
    doc.transact(() => {
      for (let i = 0; i < MAX_OBJECTS - 1; i++) getObjectsMap(doc).set(`o${i}`, new Y.Map());
    });
    createObject(doc, shapeAt({ x: 0, y: 0 }));
    const { ctx, state } = testToolContext(doc);
    const tool = createShapeHandlers();
    tool.onPointerDown(at(0, 0), ctx);
    tool.onPointerMove(at(80, 40), ctx);
    expect(() => tool.onPointerUp(at(80, 40), ctx)).toThrow(BoardDocError);
    expect(state.shapeDraft).toBeNull();
    expect(state.tools).toEqual([]);
  });
});
