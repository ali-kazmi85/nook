import { describe, expect, it } from 'vitest';
import {
  EXPORT_PADDING,
  exportFileName,
  exportFrame,
  MAX_PNG_PIXELS,
  MAX_PNG_SIDE,
  pngSize,
} from './frame';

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
  const within = (size: { width: number; height: number }) => {
    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(MAX_PNG_SIDE);
    expect(size.width * size.height).toBeLessThanOrEqual(MAX_PNG_PIXELS);
  };

  it('is exactly twice a small frame', () => {
    expect(pngSize({ x: -10, y: 0, width: 264, height: 164 })).toEqual({
      scale: 2,
      width: 528,
      height: 328,
    });
  });

  it('stays at 2× with the long side exactly on the side cap', () => {
    expect(pngSize({ x: 0, y: 0, width: MAX_PNG_SIDE / 2, height: 100 })).toEqual({
      scale: 2,
      width: MAX_PNG_SIDE,
      height: 200,
    });
  });

  it('stays at 2× with the area exactly on the area cap', () => {
    // 2000 × 2000 units are 4000 × 4000 px at 2×: 16,000,000, right on the cap.
    expect(pngSize({ x: 0, y: 0, width: 2000, height: 2000 })).toEqual({
      scale: 2,
      width: 4000,
      height: 4000,
    });
    expect(MAX_PNG_PIXELS).toBe(4000 * 4000);
  });

  it('scales a wide frame down evenly to the side cap, keeping the aspect ratio', () => {
    const size = pngSize({ x: 0, y: 0, width: 10_064, height: 2064 });
    expect(size.scale).toBeCloseTo(MAX_PNG_SIDE / 10_064, 12);
    expect(size).toMatchObject({
      width: MAX_PNG_SIDE,
      height: Math.floor(2064 * (MAX_PNG_SIDE / 10_064)),
    });
    within(size);
  });

  it('puts the capped side at exactly 8192, even where floating point lands just under', () => {
    // 8474 × (8192 / 8474) is 8191.999… in floating point.
    expect(8474 * (MAX_PNG_SIDE / 8474)).toBeLessThan(MAX_PNG_SIDE);
    expect(pngSize({ x: 0, y: 0, width: 8474, height: 100 }).width).toBe(MAX_PNG_SIDE);
  });

  it('caps the taller side too', () => {
    const size = pngSize({ x: 0, y: 0, width: 3000, height: 50_000 });
    expect(size).toMatchObject({
      width: Math.floor(3000 * (MAX_PNG_SIDE / 50_000)),
      height: MAX_PNG_SIDE,
    });
    within(size);
  });

  it('scales a large, squarish frame down evenly to the area cap', () => {
    const size = pngSize({ x: 0, y: 0, width: 3564, height: 2564 });
    const scale = Math.sqrt(MAX_PNG_PIXELS / (3564 * 2564));
    expect(size.scale).toBeCloseTo(scale, 12);
    expect(size).toMatchObject({
      width: Math.floor(3564 * scale),
      height: Math.floor(2564 * scale),
    });
    expect(size.width).toBeLessThan(MAX_PNG_SIDE);
    within(size);
    // Rounding down loses at most a pixel a side.
    expect(size.width * size.height).toBeGreaterThan(MAX_PNG_PIXELS - size.width - size.height);
  });

  it('obeys both caps whatever the frame', () => {
    for (const [width, height] of [
      [8191, 8191],
      [4097, 4097],
      [100_000, 99_999],
      [4096, 1],
      [12_345, 6789],
    ] as const) {
      within(pngSize({ x: 0, y: 0, width, height }));
    }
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
