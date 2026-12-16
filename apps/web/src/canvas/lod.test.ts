import { describe, expect, it } from 'vitest';
import { COARSE_STEP, coarsePoints } from './lod';

describe('coarsePoints', () => {
  it('keeps points at least COARSE_STEP apart, plus the first and last', () => {
    const points = Array.from({ length: 11 }, (_, i) => [i * 2, 0]).flat();
    expect(coarsePoints(points)).toEqual([0, 0, 8, 0, 16, 0, 20, 0]);
    expect(COARSE_STEP).toBe(8);
  });

  it('leaves sparse and tiny strokes alone', () => {
    expect(coarsePoints([0, 0, 50, 0, 100, 0])).toEqual([0, 0, 50, 0, 100, 0]);
    expect(coarsePoints([5, 5])).toEqual([5, 5]);
    expect(coarsePoints([0, 0, 1, 1])).toEqual([0, 0, 1, 1]);
  });

  it('returns the same array for the same points', () => {
    const points = [0, 0, 1, 0, 2, 0, 30, 0];
    expect(coarsePoints(points)).toBe(coarsePoints(points));
  });
});
