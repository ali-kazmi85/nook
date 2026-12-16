import { pointSegmentDistance } from '@/canvas/segments';

/** RDP tolerance tried first when a stroke is over its point budget, in world units. */
const FIRST_TOLERANCE = 0.25;

/**
 * Ramer–Douglas–Peucker on flat `[x0, y0, x1, y1, ...]` points: which points to keep so
 * that no dropped point is further than `tolerance` from the kept polyline. The first
 * and last points are always kept. Iterative, so long strokes can't overflow the stack.
 */
export function rdpKeep(points: readonly number[], tolerance: number): boolean[] {
  const count = points.length / 2;
  const keep = new Array<boolean>(count).fill(false);
  if (count === 0) return keep;
  keep[0] = true;
  keep[count - 1] = true;
  const at = (i: number, axis: 0 | 1) => points[i * 2 + axis] ?? 0;
  const ranges: [number, number][] = [[0, count - 1]];
  for (let range = ranges.pop(); range; range = ranges.pop()) {
    const [first, last] = range;
    let furthest = -1;
    let furthestDistance = tolerance;
    for (let i = first + 1; i < last; i++) {
      const distance = pointSegmentDistance(
        at(i, 0),
        at(i, 1),
        at(first, 0),
        at(first, 1),
        at(last, 0),
        at(last, 1),
      );
      if (distance > furthestDistance) {
        furthest = i;
        furthestDistance = distance;
      }
    }
    if (furthest === -1) continue;
    keep[furthest] = true;
    ranges.push([first, furthest], [furthest, last]);
  }
  return keep;
}

/**
 * Indices of the points (finite coordinates) to keep so a stroke fits in `maxPoints`:
 * all of them if it already fits, otherwise RDP at the smallest tolerance (doubling
 * from a quarter unit) that gets it under the budget, so the shape changes as little
 * as needed. At worst only the two ends are left, so `maxPoints` must be at least 2.
 */
export function simplifyIndices(points: readonly number[], maxPoints: number): number[] {
  if (maxPoints < 2) throw new RangeError('A simplified stroke keeps at least its two ends');
  const count = points.length / 2;
  const all = Array.from({ length: count }, (_, i) => i);
  if (count <= maxPoints) return all;
  for (let tolerance = FIRST_TOLERANCE; ; tolerance *= 2) {
    const keep = rdpKeep(points, tolerance);
    const kept = all.filter((i) => keep[i]);
    if (kept.length <= maxPoints) return kept;
  }
}
