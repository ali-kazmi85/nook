import { describe, expect, it } from 'vitest';
import { ARROWHEAD_LENGTH, ARROWHEAD_SPREAD, arrowheadPoints } from './arrowhead';

const L = ARROWHEAD_LENGTH;
const S = ARROWHEAD_SPREAD;

describe('arrowheadPoints', () => {
  it('opens back from the end point along the last segment', () => {
    expect(arrowheadPoints([0, 0, 100, 0], 'end')).toEqual([100 - L, S, 100, 0, 100 - L, -S]);
  });

  it('points the other way at the start', () => {
    expect(arrowheadPoints([0, 0, 100, 0], 'start')).toEqual([L, -S, 0, 0, L, S]);
  });

  it('follows a vertical line downwards', () => {
    const head = arrowheadPoints([0, 0, 0, 50], 'end') ?? [];
    expect(head[2]).toBe(0);
    expect(head[3]).toBe(50);
    expect(head[1]).toBeCloseTo(50 - L);
    expect(head[5]).toBeCloseTo(50 - L);
    expect(Math.abs((head[0] ?? 0) - (head[4] ?? 0))).toBeCloseTo(2 * S);
  });

  it('skips repeated end points to find a direction', () => {
    expect(arrowheadPoints([0, 0, 100, 0, 100, 0], 'end')).toEqual(
      arrowheadPoints([0, 0, 100, 0], 'end'),
    );
  });

  it('is null when the line has no length', () => {
    expect(arrowheadPoints([5, 5, 5, 5], 'end')).toBeNull();
  });
});
