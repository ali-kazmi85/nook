import { describe, expect, it } from 'vitest';
import { cachedStrokeOutline, strokeMaxRadius, strokeOutline } from './strokeOutline';

const line = Array.from({ length: 30 }, (_, i) => [i * 4, 0]).flat();

/** The furthest any outline point lies from the x axis (the line's centre). */
function reach(outline: number[]): number {
  return Math.max(...outline.filter((_, i) => i % 2 === 1).map(Math.abs));
}

describe('strokeOutline', () => {
  it('outlines the stroke as a closed polygon of x/y pairs', () => {
    const outline = strokeOutline(line, undefined, 4, true);
    expect(outline.length).toBeGreaterThan(8);
    expect(outline.length % 2).toBe(0);
    expect(outline.every(Number.isFinite)).toBe(true);
  });

  it('follows pen pressure, never past strokeMaxRadius', () => {
    const pressure = (value: number) => new Array<number>(line.length / 2).fill(value);
    const light = strokeOutline(line, pressure(0), 10, true);
    const firm = strokeOutline(line, pressure(1), 10, true);
    expect(reach(firm)).toBeGreaterThan(reach(light) * 2);
    expect(reach(firm)).toBeLessThanOrEqual(strokeMaxRadius(10) + 1e-9);
    expect(reach(firm)).toBeGreaterThan(strokeMaxRadius(10) * 0.95);
  });

  it('draws a single point as a dot', () => {
    const dot = strokeOutline([5, 5], undefined, 4, true);
    expect(dot.length).toBeGreaterThan(4);
  });
});

describe('cachedStrokeOutline', () => {
  it('reuses the outline for the same points, and redraws when the width changes', () => {
    const points = [...line];
    const first = cachedStrokeOutline(points, undefined, 4);
    expect(cachedStrokeOutline(points, undefined, 4)).toBe(first);
    const wider = cachedStrokeOutline(points, undefined, 8);
    expect(wider).not.toBe(first);
    expect(reach(wider)).toBeGreaterThan(reach(first));
  });
});
