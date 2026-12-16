import type { Point } from './camera';

/** The distance from point p to segment ab (a single point when a equals b). */
export function pointSegmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t =
    lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function cross(o: Point, a: Point, b: Point): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/** Whether segments ab and cd properly cross (touching ends are caught by the distances). */
function crosses(a: Point, b: Point, c: Point, d: Point): boolean {
  return cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0;
}

/** The shortest distance between segments ab and cd (either may be a single point). */
export function segmentDistance(a: Point, b: Point, c: Point, d: Point): number {
  if (crosses(a, b, c, d)) return 0;
  return Math.min(
    pointSegmentDistance(a.x, a.y, c.x, c.y, d.x, d.y),
    pointSegmentDistance(b.x, b.y, c.x, c.y, d.x, d.y),
    pointSegmentDistance(c.x, c.y, a.x, a.y, b.x, b.y),
    pointSegmentDistance(d.x, d.y, a.x, a.y, b.x, b.y),
  );
}
