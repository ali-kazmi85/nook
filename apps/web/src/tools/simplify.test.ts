import { describe, expect, it } from 'vitest';
import { pointSegmentDistance } from '@/canvas/segments';
import { rdpKeep, simplifyIndices } from './simplify';

/** A wobbly line: `count` points along x, with a sine wiggle of `amplitude`. */
function wiggle(count: number, amplitude: number): number[] {
  return Array.from({ length: count }, (_, i) => [i, Math.sin(i / 5) * amplitude]).flat();
}

/** How far the furthest original point is from the polyline through the kept ones. */
function maxDeviation(points: number[], kept: number[]): number {
  let worst = 0;
  for (let i = 0; i < points.length / 2; i++) {
    let best = Infinity;
    for (let k = 0; k + 1 < kept.length; k++) {
      const a = kept[k] ?? 0;
      const b = kept[k + 1] ?? 0;
      best = Math.min(
        best,
        pointSegmentDistance(
          points[i * 2] ?? 0,
          points[i * 2 + 1] ?? 0,
          points[a * 2] ?? 0,
          points[a * 2 + 1] ?? 0,
          points[b * 2] ?? 0,
          points[b * 2 + 1] ?? 0,
        ),
      );
    }
    worst = Math.max(worst, best);
  }
  return worst;
}

describe('rdpKeep', () => {
  it('reduces a straight line to its two ends', () => {
    const line = Array.from({ length: 50 }, (_, i) => [i * 2, i]).flat();
    const keep = rdpKeep(line, 0.1);
    expect(keep.filter(Boolean)).toHaveLength(2);
    expect(keep[0]).toBe(true);
    expect(keep.at(-1)).toBe(true);
  });

  it('keeps the corners of a polyline', () => {
    // An L: right along the top, then down. The corner (index 10) must survive.
    const l = [
      ...Array.from({ length: 11 }, (_, i) => [i * 10, 0]).flat(),
      ...Array.from({ length: 10 }, (_, i) => [100, (i + 1) * 10]).flat(),
    ];
    const keep = rdpKeep(l, 1);
    expect(keep.flatMap((kept, i) => (kept ? [i] : []))).toEqual([0, 10, 20]);
  });

  it('keeps every dropped point within the tolerance of the result', () => {
    const points = wiggle(400, 20);
    const keep = rdpKeep(points, 0.5);
    const kept = keep.flatMap((k, i) => (k ? [i] : []));
    expect(kept.length).toBeLessThan(400);
    expect(maxDeviation(points, kept)).toBeLessThanOrEqual(0.5);
  });

  it('handles a closed loop whose ends meet', () => {
    const loop = Array.from({ length: 41 }, (_, i) => {
      const angle = (i / 40) * Math.PI * 2;
      return [Math.cos(angle) * 50, Math.sin(angle) * 50];
    }).flat();
    const kept = rdpKeep(loop, 1).filter(Boolean).length;
    expect(kept).toBeGreaterThan(4);
  });

  it('keeps a single point', () => {
    expect(rdpKeep([3, 4], 1)).toEqual([true]);
  });
});

// Strokes of 5,000 to 10,000 points: half a second or so of CPU alone, past Vitest's 5 s
// default when other test runs share the machine (issue 205).
describe('simplifyIndices', { timeout: 30_000 }, () => {
  it('keeps every point of a stroke that fits', () => {
    expect(simplifyIndices(wiggle(100, 20), 100)).toEqual(Array.from({ length: 100 }, (_, i) => i));
  });

  it('brings a long stroke under the limit, keeping both ends, in order', () => {
    const points = wiggle(10_000, 40);
    const kept = simplifyIndices(points, 2_000);
    expect(kept.length).toBeLessThanOrEqual(2_000);
    expect(kept[0]).toBe(0);
    expect(kept.at(-1)).toBe(9_999);
    expect(kept).toEqual([...kept].sort((a, b) => a - b));
    // The shape survives: no dropped point is visibly off the simplified line.
    expect(maxDeviation(points, kept)).toBeLessThan(2);
  });

  it('keeps as much detail as the limit allows', () => {
    // A tight limit needs a coarser tolerance than a loose one.
    const points = wiggle(5_000, 40);
    const loose = simplifyIndices(points, 2_000);
    const tight = simplifyIndices(points, 100);
    expect(tight.length).toBeLessThanOrEqual(100);
    expect(loose.length).toBeGreaterThan(tight.length);
    expect(maxDeviation(points, loose)).toBeLessThan(maxDeviation(points, tight));
  });

  it('falls back to the two ends for a limit of 2', () => {
    expect(simplifyIndices(wiggle(50, 40), 2)).toEqual([0, 49]);
  });

  it('refuses a limit under 2', () => {
    expect(() => simplifyIndices(wiggle(5, 1), 1)).toThrow(RangeError);
  });
});
