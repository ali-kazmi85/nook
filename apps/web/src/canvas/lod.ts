/**
 * Level of detail for zoomed-out drawing (below `DETAIL_ZOOM`, 0.3). At that zoom a
 * world unit is under a third of a pixel, so a stroke's dense pen points can be thinned
 * to ones at least `COARSE_STEP` apart (under 1.2 px on screen) without a visible change.
 */
export const COARSE_STEP = 4;

const cache = new WeakMap<readonly number[], readonly number[]>();

/** Flat `[x0, y0, x1, y1, ...]` points thinned to `COARSE_STEP`; first and last are kept. */
export function coarsePoints(points: readonly number[]): readonly number[] {
  const cached = cache.get(points);
  if (cached) return cached;
  const result: number[] = [];
  let lastX = Number.NaN;
  let lastY = Number.NaN;
  for (let i = 0; i + 1 < points.length; i += 2) {
    const x = points[i] ?? 0;
    const y = points[i + 1] ?? 0;
    const last = i + 2 >= points.length - 1;
    if (result.length === 0 || last || Math.hypot(x - lastX, y - lastY) >= COARSE_STEP) {
      result.push(x, y);
      lastX = x;
      lastY = y;
    }
  }
  cache.set(points, result);
  return result;
}
