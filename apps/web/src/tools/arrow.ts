import type { NewBoardObject } from '@nook/shared';
import type { Point } from '@/canvas/camera';
import { roundHundredths as round } from '@/canvas/precision';
import { createDragHandlers } from './dragCreate';

type NewArrow = Extract<NewBoardObject, { type: 'arrow' }>;

/** Shift snaps the arrow to multiples of this angle. */
const SNAP = Math.PI / 4;

/** Where `b` ends up when the line from `a` is snapped to the nearest 45°, keeping its length. */
export function snapAngle(a: Point, b: Point): Point {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  const angle = Math.round(Math.atan2(b.y - a.y, b.x - a.x) / SNAP) * SNAP;
  return { x: a.x + Math.cos(angle) * length, y: a.y + Math.sin(angle) * length };
}

/** The arrow from `a` to `b` (world points), with a head at `b`; `snap` keeps it to 45° steps. */
export function arrowBetween(a: Point, b: Point, snap: boolean): NewArrow {
  const end = snap ? snapAngle(a, b) : b;
  return {
    type: 'arrow',
    x: round(a.x),
    y: round(a.y),
    rotation: 0,
    points: [0, 0, round(end.x - a.x), round(end.y - a.y)],
    color: 'ink',
    dashed: false,
    startArrowhead: false,
    endArrowhead: true,
  };
}

/**
 * The line/arrow tool (A): drag from start to end for an arrow with its head at the
 * end; shift snaps it to 45°. A click makes nothing. The selection toolbar makes it
 * dashed or takes the head off, which leaves a plain line.
 */
export function createArrowHandlers() {
  return createDragHandlers({
    drag: (start, end) => arrowBetween(start.world, end.world, end.shiftKey),
    click: () => null,
  });
}
