import type { NewBoardObject } from '@nook/shared';
import type { Point } from '@/canvas/camera';
import { roundHundredths as round } from '@/canvas/precision';
import { createDragHandlers } from './dragCreate';

/** A click drops a shape the size of the "Landing" box in 02-board-active.png. */
export const SHAPE_SIZE = { w: 210, h: 76 } as const;
/** The thinnest side a dragged shape gets, in world units. */
export const MIN_SHAPE_SIDE = 8;

type NewShape = Extract<NewBoardObject, { type: 'rect' }>;

function rect(x: number, y: number, w: number, h: number): NewShape {
  return {
    type: 'rect',
    x: round(x),
    y: round(y),
    w: Math.max(round(w), MIN_SHAPE_SIDE),
    h: Math.max(round(h), MIN_SHAPE_SIDE),
    rotation: 0,
    text: '',
    color: 'ink',
    dashed: false,
  };
}

/** The rectangle dragged from `a` to `b` (world points); `square` makes both sides the longer. */
export function shapeBetween(a: Point, b: Point, square: boolean): NewShape {
  let w = Math.abs(b.x - a.x);
  let h = Math.abs(b.y - a.y);
  if (square) w = h = Math.max(w, h);
  return rect(b.x >= a.x ? a.x : a.x - w, b.y >= a.y ? a.y : a.y - h, w, h);
}

/** The rectangle a click makes, centred on the point. */
export function shapeAt(center: Point): NewShape {
  return rect(center.x - SHAPE_SIZE.w / 2, center.y - SHAPE_SIZE.h / 2, SHAPE_SIZE.w, SHAPE_SIZE.h);
}

/**
 * The rectangle tool (R): drag out a rectangle, holding shift for a square, or click
 * for a default-sized one. The selection toolbar switches it to an ellipse.
 */
export function createShapeHandlers() {
  return createDragHandlers({
    drag: (start, end) => shapeBetween(start.world, end.world, end.shiftKey),
    click: (start) => shapeAt(start.world),
  });
}
