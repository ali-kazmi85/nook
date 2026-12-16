import type { BoardObject, ObjectPatch } from '@nook/shared';
import { cachedObjectBounds, intersects } from './bounds';
import type { Bounds } from './camera';

/** The smallest box a line or arrow's transform handles wrap, in world units. */
const MIN_PROXY_EXTENT = 16;

/** A Konva node's own transform, as the Transformer leaves it. */
export interface NodeTransform {
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
}

/** The attrs of the invisible rect the Transformer handles stand in for an object. */
export interface ProxyBox {
  x: number;
  y: number;
  rotation: number;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
}

export function moveObject(object: BoardObject, dx: number, dy: number): BoardObject {
  return { ...object, x: object.x + dx, y: object.y + dy };
}

/** Strokes keep their points once drawn (ADR-002), so they can move and turn but not resize. */
export function canResize(object: BoardObject): boolean {
  return object.type !== 'stroke';
}

function pointExtent(points: readonly number[], axis: 0 | 1): [min: number, size: number] {
  let min = Infinity;
  let max = -Infinity;
  for (let i = axis; i < points.length; i += 2) {
    const value = points[i] ?? 0;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  const size = Math.max(max - min, MIN_PROXY_EXTENT);
  return [(min + max) / 2 - size / 2, size];
}

/**
 * A rect in the object's own frame (rotation around its `x`/`y`, like the shapes): its
 * box for boxed objects, and the box around the points for lines and strokes. Offset
 * by the box's corner, so scaling the rect scales the object's points around `x`/`y`.
 */
export function proxyBox(object: BoardObject): ProxyBox {
  const placed = { x: object.x, y: object.y, rotation: object.rotation };
  if (!('points' in object)) {
    return { ...placed, width: object.w, height: object.h, offsetX: 0, offsetY: 0 };
  }
  const [minX, width] = pointExtent(object.points, 0);
  const [minY, height] = pointExtent(object.points, 1);
  // `0 - min`, not `-min`: a zero offset stays 0 rather than -0.
  return { ...placed, width, height, offsetX: 0 - minX, offsetY: 0 - minY };
}

/** The object after its proxy was moved, turned and scaled to `node`. */
export function applyNodeTransform(object: BoardObject, node: NodeTransform): BoardObject {
  const placed = { ...object, x: node.x, y: node.y, rotation: node.rotation };
  if (!canResize(object) || (node.scaleX === 1 && node.scaleY === 1)) return placed;
  if ('points' in placed) {
    const points = placed.points.map(
      (value, i) => value * (i % 2 === 0 ? node.scaleX : node.scaleY),
    );
    return { ...placed, points };
  }
  return { ...placed, w: placed.w * node.scaleX, h: placed.h * node.scaleY };
}

function samePoints(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** The geometry props that differ between two versions of an object, for `updateObjects`. */
export function geometryPatch(before: BoardObject, after: BoardObject): ObjectPatch {
  const patch: ObjectPatch = {};
  if (after.x !== before.x) patch.x = after.x;
  if (after.y !== before.y) patch.y = after.y;
  if (after.rotation !== before.rotation) patch.rotation = after.rotation;
  if ('w' in after && 'w' in before) {
    if (after.w !== before.w) patch.w = after.w;
    if (after.h !== before.h) patch.h = after.h;
  }
  if ('points' in after && 'points' in before && !samePoints(after.points, before.points)) {
    patch.points = after.points;
  }
  return patch;
}

/** Ids of the objects whose bounds touch the marquee, back to front. */
export function idsInMarquee(objects: readonly BoardObject[], marquee: Bounds): string[] {
  return objects
    .filter((object) => intersects(cachedObjectBounds(object), marquee))
    .map((object) => object.id);
}
