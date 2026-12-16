import { createObject, getObject, type NewBoardObject } from '@nook/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testToolContext } from '@/test/toolContext';
import { LIVE_EDIT_INTERVAL } from '@/canvas/liveEdit';
import { createSelectHandlers, DRAG_THRESHOLD } from './select';
import type { ToolPointerEvent } from './tools';

const note = (x: number, y: number): NewBoardObject => ({
  type: 'sticky',
  x,
  y,
  w: 100,
  h: 100,
  rotation: 0,
  text: '',
  color: 'butter',
  fontSize: 16,
});

/** A pointer event at world = screen coordinates (camera at 100%). */
const at = (x: number, y: number, shiftKey = false): ToolPointerEvent => ({
  pointerId: 1,
  button: 0,
  screen: { x, y },
  world: { x, y },
  shiftKey,
  zoom: 1,
  pressure: null,
});

function setup() {
  const { doc, ctx, state } = testToolContext();
  const a = createObject(doc, note(0, 0));
  const b = createObject(doc, note(200, 0));
  const c = createObject(doc, note(0, 300));
  const select = createSelectHandlers();
  const click = (x: number, y: number, shift = false) => {
    select.onPointerDown(at(x, y, shift), ctx);
    select.onPointerUp(at(x, y, shift), ctx);
  };
  const drag = (from: [number, number], to: [number, number], shift = false) => {
    select.onPointerDown(at(...from, shift), ctx);
    select.onPointerMove(at(...to, shift), ctx);
    select.onPointerUp(at(...to, shift), ctx);
  };
  return { doc, ctx, state, a, b, c, select, click, drag };
}

describe('select tool', () => {
  it('selects the clicked object and deselects on empty canvas', () => {
    const { state, a, b, click } = setup();
    click(50, 50);
    expect(state.selection).toEqual([a]);
    click(250, 50);
    expect(state.selection).toEqual([b]);
    click(150, 150);
    expect(state.selection).toEqual([]);
  });

  it('toggles objects in and out of the selection with shift', () => {
    const { state, a, b, click } = setup();
    click(50, 50);
    click(250, 50, true);
    expect(state.selection).toEqual([a, b]);
    click(50, 50, true);
    expect(state.selection).toEqual([b]);
    // Shift on empty canvas keeps the selection.
    click(150, 150, true);
    expect(state.selection).toEqual([b]);
  });

  it('a plain click on part of a multi-selection selects just that object', () => {
    const { state, b, click } = setup();
    click(50, 50);
    click(250, 50, true);
    click(250, 50);
    expect(state.selection).toEqual([b]);
  });

  it('a marquee selects the objects it touches, adding to the selection with shift', () => {
    const { state, a, b, c, drag, click, select, ctx } = setup();
    drag([-10, -10], [210, 20]);
    expect(state.selection).toEqual([a, b]);
    expect(state.marquee).toBeNull();

    click(50, 350);
    select.onPointerDown(at(150, 50, true), ctx);
    select.onPointerMove(at(260, 60, true), ctx);
    expect(state.marquee).toEqual({ minX: 150, minY: 50, maxX: 260, maxY: 60 });
    select.onPointerUp(at(260, 60, true), ctx);
    expect(state.selection).toEqual([c, b]);
  });

  it('dragging moves the whole selection in one final write and clears the preview', () => {
    const { doc, state, a, b, c, click, drag } = setup();
    click(50, 50);
    click(250, 50, true);
    drag([60, 60], [100, 90]);
    expect(getObject(doc, a)).toMatchObject({ x: 40, y: 30 });
    expect(getObject(doc, b)).toMatchObject({ x: 240, y: 30 });
    expect(getObject(doc, c)).toMatchObject({ x: 0, y: 300 });
    expect(state.selection).toEqual([a, b]);
    expect(state.preview).toBeNull();
  });

  it('dragging an unselected object selects and moves just it', () => {
    const { doc, state, b, click, drag } = setup();
    click(50, 50);
    drag([250, 50], [260, 70]);
    expect(state.selection).toEqual([b]);
    expect(getObject(doc, b)).toMatchObject({ x: 210, y: 20 });
  });

  it('ignores jitter under the drag threshold', () => {
    const { doc, a, drag } = setup();
    let updates = 0;
    doc.on('update', () => updates++);
    drag([50, 50], [51, 51]);
    expect(updates).toBe(0);
    expect(getObject(doc, a)).toMatchObject({ x: 0, y: 0 });
  });

  it('a cancelled drag keeps where it got to', () => {
    const { doc, state, a, select, ctx } = setup();
    select.onPointerDown(at(50, 50), ctx);
    select.onPointerMove(at(80, 50), ctx);
    select.onPointerCancel(at(80, 50), ctx);
    expect(getObject(doc, a)).toMatchObject({ x: 30, y: 0 });
    expect(state.preview).toBeNull();
  });

  describe('live updates while dragging', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('a drag that comes back to where it began puts the object back', () => {
      const { doc, state, a, select, ctx } = setup();
      select.onPointerDown(at(50, 50), ctx);
      select.onPointerMove(at(100, 50), ctx);
      // The first move is written live at once, so others saw it at x = 50.
      expect(getObject(doc, a)).toMatchObject({ x: 50 });
      vi.advanceTimersByTime(LIVE_EDIT_INTERVAL * 2);
      select.onPointerMove(at(50, 50), ctx);
      select.onPointerUp(at(50, 50), ctx);
      expect(getObject(doc, a)).toMatchObject({ x: 0, y: 0 });
      expect(state.preview).toBeNull();
      vi.advanceTimersByTime(200);
      expect(getObject(doc, a)).toMatchObject({ x: 0, y: 0 });
    });

    it('previews every move locally and writes the doc at most ~20 times a second', () => {
      const { doc, state, a, select, ctx } = setup();
      let updates = 0;
      doc.on('update', () => updates++);
      select.onPointerDown(at(50, 50), ctx);
      // A one-second drag with a pointer event every 4 ms (250 Hz).
      for (let t = 1; t <= 250; t++) {
        select.onPointerMove(at(50 + t, 50), ctx);
        if (t >= DRAG_THRESHOLD) expect(state.preview?.get(a)).toMatchObject({ x: t });
        vi.advanceTimersByTime(4);
      }
      expect(updates).toBeGreaterThan(10);
      expect(updates).toBeLessThanOrEqual(1000 / LIVE_EDIT_INTERVAL + 1);
      // Others saw it move before the release.
      expect(getObject(doc, a)?.x).toBeGreaterThan(200);

      select.onPointerUp(at(300, 50), ctx);
      expect(getObject(doc, a)).toMatchObject({ x: 250 });
      // The release writes once, and no live write is left to land after it.
      const afterRelease = updates;
      vi.advanceTimersByTime(200);
      expect(updates).toBe(afterRelease);
    });
  });
});
