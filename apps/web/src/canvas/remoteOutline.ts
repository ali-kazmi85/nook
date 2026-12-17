import type { BoardObject } from '@nook/shared';
import type { Point } from './camera';
import { proxyBox, type ProxyBox } from './transform';

/** Screen pixels between an object and the outline around it, as in 02-board-active.png. */
export const OUTLINE_GAP = 4;

/**
 * The box of someone else's outline around an object (RT-05): its turned box
 * (`proxyBox`), grown by `OUTLINE_GAP` screen pixels on every side at this zoom. Konva
 * attributes: the rect turns by `rotation` around `x`/`y`, its local origin shifted by
 * the offsets.
 */
export function outlineBox(object: BoardObject, zoom: number): ProxyBox {
  const box = proxyBox(object);
  const gap = OUTLINE_GAP / zoom;
  return {
    ...box,
    offsetX: box.offsetX + gap,
    offsetY: box.offsetY + gap,
    width: box.width + gap * 2,
    height: box.height + gap * 2,
  };
}

/** Where a point of an outline box (in its own unturned coordinates) lands in the world. */
export function outlinePoint(box: ProxyBox, local: Point): Point {
  const radians = (box.rotation * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const dx = local.x - box.offsetX;
  const dy = local.y - box.offsetY;
  return { x: box.x + dx * cos - dy * sin, y: box.y + dx * sin + dy * cos };
}

/**
 * Where an "is editing" tag sits (its bottom-right corner, in the world): the top-right
 * corner of the box around the turned outline. The tag grows up and to the left from
 * there, so it stays above the object at any angle. Unturned, and at a note's small
 * tilt, that is the outline's own top-right corner or within a few pixels of it; at
 * larger angles no corner of the outline has the whole object below it (at -60° the
 * corner furthest up and right still has the object's top edge above it to its left).
 */
export function outlineTagAnchor(object: BoardObject, zoom: number): Point {
  const box = outlineBox(object, zoom);
  const corners = [
    { x: 0, y: 0 },
    { x: box.width, y: 0 },
    { x: box.width, y: box.height },
    { x: 0, y: box.height },
  ].map((local) => outlinePoint(box, local));
  return {
    x: Math.max(...corners.map((corner) => corner.x)),
    y: Math.min(...corners.map((corner) => corner.y)),
  };
}
