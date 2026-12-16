import { getObjectsSorted } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { testToolContext } from '@/test/toolContext';
import { arrowBetween, createArrowHandlers, snapAngle } from './arrow';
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

describe('arrowBetween', () => {
  it('starts at the press and ends at the pointer, with a head at the end', () => {
    expect(arrowBetween({ x: 100, y: 50 }, { x: 230, y: 20 }, false)).toEqual({
      type: 'arrow',
      x: 100,
      y: 50,
      rotation: 0,
      points: [0, 0, 130, -30],
      color: 'ink',
      dashed: false,
      startArrowhead: false,
      endArrowhead: true,
    });
  });

  it('snaps to 45° steps with shift, keeping the length', () => {
    const end = snapAngle({ x: 0, y: 0 }, { x: 100, y: 10 });
    expect(end.x).toBeCloseTo(Math.hypot(100, 10));
    expect(end.y).toBeCloseTo(0);
    const diagonal = arrowBetween({ x: 0, y: 0 }, { x: 100, y: 90 }, true);
    expect(diagonal.points[2]).toBeCloseTo(diagonal.points[3] ?? 0, 1);
  });
});

describe('arrow tool handlers', () => {
  it('creates the dragged arrow, selects it and goes back to select', () => {
    const { doc, ctx, state } = testToolContext();
    const tool = createArrowHandlers();
    tool.onPointerDown(at(100, 100), ctx);
    tool.onPointerMove(at(150, 100), ctx);
    expect(state.shapeDraft).toMatchObject({ type: 'arrow', points: [0, 0, 50, 0] });
    tool.onPointerUp(at(240, 100), ctx);
    const [arrow] = getObjectsSorted(doc);
    expect(arrow).toMatchObject({ type: 'arrow', x: 100, y: 100, points: [0, 0, 140, 0] });
    expect(state.selection).toEqual([arrow?.id]);
    expect(state.tools).toEqual(['select']);
    expect(state.shapeDraft).toBeNull();
  });

  it('makes nothing on a click and stays on the tool', () => {
    const { doc, ctx, state } = testToolContext();
    const tool = createArrowHandlers();
    tool.onPointerDown(at(100, 100), ctx);
    tool.onPointerUp(at(101, 100), ctx);
    expect(getObjectsSorted(doc)).toEqual([]);
    expect(state.tools).toEqual([]);
  });
});
