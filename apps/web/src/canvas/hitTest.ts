import type { BoardObject } from '@nook/shared';
import { cachedObjectBounds } from './bounds';
import type { Point } from './camera';

/** Whether a world point lies on the object: its rotated box, or the bounds of a line or stroke. */
export function hitsObject(object: BoardObject, point: Point): boolean {
  if ('points' in object) {
    const b = cachedObjectBounds(object);
    return point.x >= b.minX && point.x <= b.maxX && point.y >= b.minY && point.y <= b.maxY;
  }
  // Into the object's frame: undo the rotation around its x/y.
  const radians = (-object.rotation * Math.PI) / 180;
  const dx = point.x - object.x;
  const dy = point.y - object.y;
  const localX = dx * Math.cos(radians) - dy * Math.sin(radians);
  const localY = dx * Math.sin(radians) + dy * Math.cos(radians);
  return localX >= 0 && localX <= object.w && localY >= 0 && localY <= object.h;
}

/**
 * The topmost object at a world point, or null on empty canvas. Geometric, so the
 * object layer keeps `listening={false}` and Konva never builds a hit graph.
 */
export function objectAt(objects: readonly BoardObject[], point: Point): BoardObject | null {
  for (let i = objects.length - 1; i >= 0; i--) {
    const object = objects[i];
    if (object && hitsObject(object, point)) return object;
  }
  return null;
}
