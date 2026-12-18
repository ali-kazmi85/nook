import { describe, expect, it } from 'vitest';
import { EXPORT_PADDING, exportFileName, exportFrame, MAX_PNG_SIDE, pngSize } from './frame';

describe('exportFrame', () => {
  it('pads the content bounds by 32 on every side', () => {
    expect(exportFrame({ minX: 100, minY: 50, maxX: 300, maxY: 150 })).toEqual({
      x: 100 - EXPORT_PADDING,
      y: 50 - EXPORT_PADDING,
      width: 200 + 2 * EXPORT_PADDING,
      height: 100 + 2 * EXPORT_PADDING,
    });
  });

  it('keeps negative coordinates', () => {
    expect(exportFrame({ minX: -500, minY: -300, maxX: 400, maxY: 200 })).toEqual({
      x: -532,
      y: -332,
      width: 964,
      height: 564,
    });
  });

  it('rounds outwards to whole units, so nothing is cut off', () => {
    expect(exportFrame({ minX: 10.4, minY: -0.5, maxX: 20.2, maxY: 30.7 })).toEqual({
      x: -22,
      y: -33,
      width: 53 + 22,
      height: 63 + 33,
    });
  });
});

describe('pngSize', () => {
  it('is twice the frame', () => {
    expect(pngSize({ x: -10, y: 0, width: 264, height: 164 })).toEqual({
      scale: 2,
      width: 528,
      height: 328,
    });
  });

  it('stays at 2× up to the cap exactly', () => {
    expect(pngSize({ x: 0, y: 0, width: MAX_PNG_SIDE / 2, height: 100 })).toEqual({
      scale: 2,
      width: MAX_PNG_SIDE,
      height: 200,
    });
  });

  it('scales down evenly when a side would pass 8192 px, keeping the aspect ratio', () => {
    const size = pngSize({ x: 0, y: 0, width: 10_064, height: 2064 });
    expect(size.width).toBe(MAX_PNG_SIDE);
    expect(size.height).toBe(Math.round(2064 * (MAX_PNG_SIDE / 10_064)));
    expect(size.scale).toBeCloseTo(MAX_PNG_SIDE / 10_064, 12);
  });

  it('caps the taller side too', () => {
    const size = pngSize({ x: 0, y: 0, width: 3000, height: 50_000 });
    expect(size.height).toBe(MAX_PNG_SIDE);
    expect(size.width).toBe(Math.round(3000 * (MAX_PNG_SIDE / 50_000)));
  });

  it('is never less than a pixel', () => {
    expect(pngSize({ x: 0, y: 0, width: 100_000, height: 1 }).height).toBe(1);
  });
});

describe('exportFileName', () => {
  it('is the slug and the local date', () => {
    expect(exportFileName('design-sync', 'png', new Date(2026, 0, 5, 23, 59))).toBe(
      'design-sync-2026-01-05.png',
    );
    expect(exportFileName('हिन्दी-टीम', 'svg', new Date(2026, 11, 31, 0, 1))).toBe(
      'हिन्दी-टीम-2026-12-31.svg',
    );
  });
});
