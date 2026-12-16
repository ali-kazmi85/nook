import type { BoardObject, BoardObjectOf } from '@nook/shared';
import { cachedObjectBounds, intersects } from './bounds';
import type { Point } from './camera';
import { segmentDistance } from './segments';

/** A world point in the stroke's own frame: relative to its `x`/`y`, rotation undone. */
function toLocal(stroke: BoardObjectOf<'stroke'>, point: Point): Point {
  const radians = (-stroke.rotation * Math.PI) / 180;
  const dx = point.x - stroke.x;
  const dy = point.y - stroke.y;
  return {
    x: dx * Math.cos(radians) - dy * Math.sin(radians),
    y: dx * Math.sin(radians) + dy * Math.cos(radians),
  };
}

/**
 * Whether the eraser, swept from `from` to `to` (world), comes within `tolerance` of
 * the stroke's ink: its centre line widened by half its width. The sweep catches a
 * stroke that a fast drag crosses between two pointer events.
 */
export function eraserTouches(
  stroke: BoardObjectOf<'stroke'>,
  from: Point,
  to: Point,
  tolerance: number,
): boolean {
  const reach = stroke.width / 2 + tolerance;
  const a = toLocal(stroke, from);
  const b = toLocal(stroke, to);
  const { points } = stroke;
  let previous: Point = { x: points[0] ?? 0, y: points[1] ?? 0 };
  if (points.length === 2) return segmentDistance(a, b, previous, previous) <= reach;
  for (let i = 2; i + 1 < points.length; i += 2) {
    const next = { x: points[i] ?? 0, y: points[i + 1] ?? 0 };
    if (segmentDistance(a, b, previous, next) <= reach) return true;
    previous = next;
  }
  return false;
}

/**
 * Ids of the strokes the eraser touches on its way from `from` to `to`. Only strokes:
 * the eraser never removes notes, text or shapes (PRD 4.3).
 */
export function strokesErased(
  objects: readonly BoardObject[],
  from: Point,
  to: Point,
  tolerance: number,
): string[] {
  const sweep = {
    minX: Math.min(from.x, to.x) - tolerance,
    minY: Math.min(from.y, to.y) - tolerance,
    maxX: Math.max(from.x, to.x) + tolerance,
    maxY: Math.max(from.y, to.y) + tolerance,
  };
  const ids: string[] = [];
  for (const object of objects) {
    if (object.type !== 'stroke' || !intersects(cachedObjectBounds(object), sweep)) continue;
    if (eraserTouches(object, from, to, tolerance)) ids.push(object.id);
  }
  return ids;
}
