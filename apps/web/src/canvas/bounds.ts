import type { BoardObject } from '@nook/shared';
import type { Bounds } from './camera';
import { strokeMaxRadius } from './strokeOutline';

/** How far a line or arrow (stroke and arrowhead) reaches past its points, in world units. */
const SEGMENT_MARGIN = 10;

function emptyBounds(): Bounds {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

function include(bounds: Bounds, x: number, y: number): void {
  bounds.minX = Math.min(bounds.minX, x);
  bounds.minY = Math.min(bounds.minY, y);
  bounds.maxX = Math.max(bounds.maxX, x);
  bounds.maxY = Math.max(bounds.maxY, y);
}

function grow(bounds: Bounds, by: number): Bounds {
  return {
    minX: bounds.minX - by,
    minY: bounds.minY - by,
    maxX: bounds.maxX + by,
    maxY: bounds.maxY + by,
  };
}

/** Local outline points of an object before rotation, relative to its `x`/`y`. */
function localPoints(object: BoardObject): number[] {
  if ('points' in object) return object.points;
  return [0, 0, object.w, 0, object.w, object.h, 0, object.h];
}

/**
 * Axis-aligned world bounds of an object, including its rotation. Rotation is in
 * degrees around the object's `x`/`y`, the way Konva rotates a node by default.
 */
export function objectBounds(object: BoardObject): Bounds {
  const radians = (object.rotation * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const points = localPoints(object);
  const bounds = emptyBounds();
  for (let i = 0; i + 1 < points.length; i += 2) {
    const px = points[i] ?? 0;
    const py = points[i + 1] ?? 0;
    include(bounds, object.x + px * cos - py * sin, object.y + px * sin + py * cos);
  }
  if (object.type === 'stroke') return grow(bounds, strokeMaxRadius(object.width));
  if ('points' in object) return grow(bounds, SEGMENT_MARGIN);
  return bounds;
}

const cache = new WeakMap<BoardObject, Bounds>();

/**
 * `objectBounds`, remembered per object. The object store keeps unchanged objects'
 * identity, so after a doc change only the changed objects are measured again.
 */
export function cachedObjectBounds(object: BoardObject): Bounds {
  let bounds = cache.get(object);
  if (!bounds) {
    bounds = objectBounds(object);
    cache.set(object, bounds);
  }
  return bounds;
}

/** The union of the bounds of all objects, or null for an empty board. */
export function contentBounds(objects: readonly BoardObject[]): Bounds | null {
  if (objects.length === 0) return null;
  const bounds = emptyBounds();
  for (const object of objects) {
    const b = cachedObjectBounds(object);
    include(bounds, b.minX, b.minY);
    include(bounds, b.maxX, b.maxY);
  }
  return bounds;
}

export function intersects(a: Bounds, b: Bounds): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}
