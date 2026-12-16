import { BoardDocError, getObjectsSorted, MAX_STROKE_POINTS, type Drawing } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { testToolContext } from '@/test/toolContext';
import { createPenHandlers, newStroke, PEN_COLOR, PEN_WIDTH } from './pen';
import type { ToolPointerEvent } from './tools';

const at = (x: number, y: number, extra: Partial<ToolPointerEvent> = {}): ToolPointerEvent => ({
  pointerId: 1,
  button: 0,
  screen: { x, y },
  world: { x, y },
  shiftKey: false,
  zoom: 1,
  pressure: null,
  ...extra,
});

function setup() {
  const { doc, ctx, state } = testToolContext();
  return { doc, ctx, state, pen: createPenHandlers() };
}

describe('pen', () => {
  it('draws a draft while dragging and commits one stroke on release', () => {
    const { doc, ctx, state, pen } = setup();
    pen.onPointerDown(at(100, 200), ctx);
    expect(state.draft).toEqual({ points: [100, 200], color: PEN_COLOR, width: PEN_WIDTH });
    pen.onPointerMove(at(110, 205), ctx);
    pen.onPointerMove(at(130, 230), ctx);
    expect(state.draft?.points).toEqual([100, 200, 110, 205, 130, 230]);
    expect(getObjectsSorted(doc)).toEqual([]);

    pen.onPointerUp(at(130, 230), ctx);
    expect(state.draft).toBeNull();
    expect(getObjectsSorted(doc)).toEqual([
      {
        id: expect.any(String),
        z: expect.any(String),
        type: 'stroke',
        x: 100,
        y: 200,
        rotation: 0,
        points: [0, 0, 10, 5, 30, 30],
        color: PEN_COLOR,
        width: PEN_WIDTH,
      },
    ]);
  });

  it('commits a click as a one-point stroke (a dot)', () => {
    const { doc, ctx, pen } = setup();
    pen.onPointerDown(at(5, 5), ctx);
    pen.onPointerUp(at(5, 5), ctx);
    expect(getObjectsSorted(doc)).toEqual([expect.objectContaining({ points: [0, 0] })]);
  });

  it('skips moves under a screen pixel, at any zoom', () => {
    const { ctx, state, pen } = setup();
    pen.onPointerDown(at(0, 0, { zoom: 4 }), ctx);
    pen.onPointerMove(at(0.2, 0, { zoom: 4 }), ctx);
    expect(state.draft?.points).toEqual([0, 0]);
    pen.onPointerMove(at(0.3, 0, { zoom: 4 }), ctx);
    expect(state.draft?.points).toEqual([0, 0, 0.3, 0]);
  });

  it('records pen pressure point by point when the input has it', () => {
    const { doc, ctx, pen } = setup();
    pen.onPointerDown(at(0, 0, { pressure: 0.2 }), ctx);
    pen.onPointerMove(at(10, 0, { pressure: 0.6 }), ctx);
    pen.onPointerMove(at(20, 0, { pressure: 0.9 }), ctx);
    pen.onPointerUp(at(20, 0, { pressure: 0 }), ctx);
    expect(getObjectsSorted(doc)[0]).toMatchObject({
      points: [0, 0, 10, 0, 20, 0],
      pressure: [0.2, 0.6, 0.9],
    });
  });

  it('still commits when released off the canvas, but drops a cancelled stroke', () => {
    const { doc, ctx, state, pen } = setup();
    pen.onPointerDown(at(0, 0), ctx);
    pen.onPointerMove(at(50, 0), ctx);
    pen.onPointerCancel(at(50, 0), ctx, true);
    expect(getObjectsSorted(doc)).toHaveLength(1);

    pen.onPointerDown(at(0, 100), ctx);
    pen.onPointerMove(at(50, 100), ctx);
    pen.onPointerCancel(at(50, 100), ctx, false);
    expect(state.draft).toBeNull();
    expect(getObjectsSorted(doc)).toHaveLength(1);
    // The dropped stroke doesn't come back on the next release.
    pen.onPointerUp(at(50, 100), ctx);
    expect(getObjectsSorted(doc)).toHaveLength(1);
  });

  it('clears the draft even when the board refuses the stroke', () => {
    const { ctx, state, pen } = setup();
    pen.onPointerDown(at(0, 0), ctx);
    // Rounding overflows to Infinity, which the stroke schema rejects.
    const huge = at(Number.MAX_VALUE, 0);
    pen.onPointerMove(huge, ctx);
    expect(() => pen.onPointerUp(huge, ctx)).toThrow(BoardDocError);
    expect(state.draft).toBeNull();
  });
});

describe('newStroke', () => {
  const drawing = (points: number[], pressure?: number[]): Drawing => ({
    points,
    color: 'ink',
    width: 3,
    ...(pressure ? { pressure } : {}),
  });

  it('places the stroke at its first point, rounding to hundredths', () => {
    expect(newStroke(drawing([10.123, 20.456, 15.5, 25.999]))).toEqual({
      type: 'stroke',
      x: 10.12,
      y: 20.46,
      rotation: 0,
      points: [0, 0, 5.38, 5.54],
      color: 'ink',
      width: 3,
    });
  });

  it(`simplifies a stroke over ${MAX_STROKE_POINTS} points, keeping pressure in step`, () => {
    const count = MAX_STROKE_POINTS * 3;
    const points = Array.from({ length: count }, (_, i) => [i, Math.sin(i / 10) * 50]).flat();
    const pressure = Array.from({ length: count }, (_, i) => (i % 100) / 100);
    const stroke = newStroke(drawing(points, pressure));
    if (stroke.type !== 'stroke') throw new Error('not a stroke');
    expect(stroke.points.length / 2).toBeLessThanOrEqual(MAX_STROKE_POINTS);
    expect(stroke.pressure).toHaveLength(stroke.points.length / 2);
    // Each kept point keeps its own pressure: x is the original index here.
    stroke.points.forEach((value, i) => {
      if (i % 2 === 0) expect(stroke.pressure?.[i / 2]).toBe((value % 100) / 100);
    });
    expect(stroke.points.slice(-2)).toEqual([count - 1, expect.any(Number)]);
  });
});
