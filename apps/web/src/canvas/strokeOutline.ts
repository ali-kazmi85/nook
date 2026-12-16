import { getStroke, type StrokeOptions } from 'perfect-freehand';

/** How much pen pressure changes a stroke's thickness (perfect-freehand `thinning`). */
const THINNING = 0.5;

const OPTIONS = { thinning: THINNING, smoothing: 0.5, streamline: 0.5 } as const;

/**
 * The furthest a stroke's outline reaches from its centre line. perfect-freehand's
 * radius is `width * (0.5 - thinning * (0.5 - pressure))`, largest at full pressure.
 */
export function strokeMaxRadius(width: number): number {
  return width * (0.5 + THINNING / 2);
}

/**
 * The filled outline of a freehand stroke, smoothed by perfect-freehand, as flat
 * `[x0, y0, x1, y1, ...]` polygon points. With `pressure` (a pen's, one value per point)
 * the thickness follows it; without, it is simulated from the drawing speed.
 * `complete` is false while the stroke is still being drawn.
 */
export function strokeOutline(
  points: readonly number[],
  pressure: readonly number[] | undefined,
  width: number,
  complete: boolean,
): number[] {
  const input: number[][] = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    const x = points[i] ?? 0;
    const y = points[i + 1] ?? 0;
    input.push(pressure ? [x, y, pressure[i / 2] ?? 0.5] : [x, y]);
  }
  const options: StrokeOptions = {
    ...OPTIONS,
    size: width,
    simulatePressure: !pressure,
    last: complete,
  };
  return getStroke(input, options).flat();
}

interface CachedOutline {
  pressure: readonly number[] | undefined;
  width: number;
  outline: number[];
}

const cache = new WeakMap<readonly number[], CachedOutline>();

/**
 * `strokeOutline` for a committed stroke, remembered per points array. The object store
 * keeps an unchanged object (and its points) as it is, so panning and redrawing reuse
 * the outline; only a stroke that changed in the doc is outlined again.
 */
export function cachedStrokeOutline(
  points: readonly number[],
  pressure: readonly number[] | undefined,
  width: number,
): number[] {
  const hit = cache.get(points);
  if (hit && hit.pressure === pressure && hit.width === width) return hit.outline;
  const outline = strokeOutline(points, pressure, width, true);
  cache.set(points, { pressure, width, outline });
  return outline;
}
