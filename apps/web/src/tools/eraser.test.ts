import { createObject, getObjectsSorted, LOCAL_ORIGIN, type NewBoardObject } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { testToolContext } from '@/test/toolContext';
import { createEraserHandlers } from './eraser';
import type { ToolPointerEvent } from './tools';

const at = (x: number, y: number, zoom = 1): ToolPointerEvent => ({
  pointerId: 1,
  button: 0,
  screen: { x: x * zoom, y: y * zoom },
  world: { x, y },
  shiftKey: false,
  zoom,
  pressure: null,
});

/** A horizontal stroke from (0, y) to (200, y). */
const stroke = (y: number): NewBoardObject => ({
  type: 'stroke',
  x: 0,
  y,
  rotation: 0,
  points: [0, 0, 100, 0, 200, 0],
  color: 'clay',
  width: 2,
});

const note: NewBoardObject = {
  type: 'sticky',
  x: 0,
  y: 0,
  w: 300,
  h: 300,
  rotation: 0,
  text: '',
  color: 'butter',
  fontSize: 16,
};

function setup() {
  const { doc, ctx } = testToolContext();
  const origins: unknown[] = [];
  doc.on('afterTransaction', (transaction) => origins.push(transaction.origin));
  return { doc, ctx, origins, eraser: createEraserHandlers() };
}

const ids = (doc: ReturnType<typeof setup>['doc']) => getObjectsSorted(doc).map((o) => o.id);

describe('eraser', () => {
  it('deletes the strokes a drag passes over, as it goes', () => {
    const { doc, ctx, eraser } = setup();
    createObject(doc, stroke(50));
    const bottom = createObject(doc, stroke(150));
    const untouched = createObject(doc, stroke(400));
    eraser.onPointerDown(at(100, 10), ctx);
    eraser.onPointerMove(at(100, 60), ctx);
    expect(ids(doc)).toEqual([bottom, untouched]);
    eraser.onPointerMove(at(100, 200), ctx);
    expect(ids(doc)).toEqual([untouched]);
    eraser.onPointerUp();
    // After the release, moving no longer erases.
    eraser.onPointerMove(at(100, 400), ctx);
    expect(ids(doc)).toEqual([untouched]);
  });

  it('erases with a click on a stroke', () => {
    const { doc, ctx, eraser } = setup();
    createObject(doc, stroke(50));
    eraser.onPointerDown(at(30, 52), ctx);
    expect(ids(doc)).toEqual([]);
  });

  it('never erases notes or shapes, even with a stroke on top', () => {
    const { doc, ctx, eraser } = setup();
    const under = createObject(doc, note);
    createObject(doc, stroke(50));
    eraser.onPointerDown(at(100, 0), ctx);
    eraser.onPointerMove(at(100, 300), ctx);
    expect(ids(doc)).toEqual([under]);
  });

  it('reaches the same distance on screen at any zoom', () => {
    const { doc, ctx, eraser } = setup();
    createObject(doc, stroke(50));
    // 12 world units off the line: 6 on screen at 50% (erased), 24 at 200% (not).
    eraser.onPointerDown(at(100, 62, 2), ctx);
    expect(ids(doc)).toHaveLength(1);
    eraser.onPointerUp();
    eraser.onPointerDown(at(100, 62, 0.5), ctx);
    expect(ids(doc)).toHaveLength(0);
  });

  it('deletes with LOCAL_ORIGIN, and writes nothing when it touches no stroke', () => {
    const { doc, ctx, origins, eraser } = setup();
    createObject(doc, stroke(50));
    origins.length = 0;
    eraser.onPointerDown(at(100, 500), ctx);
    expect(origins).toEqual([]);
    eraser.onPointerMove(at(100, 0), ctx);
    expect(origins).toEqual([LOCAL_ORIGIN]);
  });

  it('keeps what it erased when the gesture is cancelled, then stops', () => {
    const { doc, ctx, eraser } = setup();
    createObject(doc, stroke(50));
    const kept = createObject(doc, stroke(150));
    eraser.onPointerDown(at(100, 40), ctx);
    eraser.onPointerMove(at(100, 60), ctx);
    eraser.onPointerCancel();
    eraser.onPointerMove(at(100, 160), ctx);
    expect(ids(doc)).toEqual([kept]);
  });
});
