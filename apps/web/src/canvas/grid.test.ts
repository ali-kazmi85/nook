import { describe, expect, it } from 'vitest';
import { MAX_ZOOM, MIN_ZOOM, screenToWorld, type Camera } from './camera';
import { GRID_SPACING, gridLayout, MAX_SCREEN_SPACING, MIN_SCREEN_SPACING } from './grid';

const viewport = { width: 1600, height: 900 };

describe('gridLayout', () => {
  it('spaces dots 24px apart at 100%', () => {
    const grid = gridLayout({ x: 0, y: 0, zoom: 1 }, viewport);
    expect(grid.step).toBe(GRID_SPACING);
    expect(grid.radius).toBe(1.5);
  });

  it('scales the spacing with zoom', () => {
    expect(gridLayout({ x: 0, y: 0, zoom: 2 }, viewport).step).toBe(48);
  });

  it('places dots on world multiples of the spacing', () => {
    const camera: Camera = { x: 37.5, y: -1003, zoom: 1.3 };
    const grid = gridLayout(camera, viewport);
    const first = screenToWorld(camera, { x: grid.originX, y: grid.originY });
    const worldStep = grid.step / camera.zoom;
    expect(Math.abs(first.x / worldStep - Math.round(first.x / worldStep))).toBeLessThan(1e-9);
    expect(Math.abs(first.y / worldStep - Math.round(first.y / worldStep))).toBeLessThan(1e-9);
  });

  it('covers the whole viewport, starting just off screen', () => {
    const grid = gridLayout({ x: 1234.5, y: -987.25, zoom: 0.7 }, viewport);
    expect(grid.originX).toBeLessThanOrEqual(0);
    expect(grid.originY).toBeLessThanOrEqual(0);
    expect(grid.originX + grid.columns * grid.step).toBeGreaterThanOrEqual(viewport.width);
    expect(grid.originY + grid.rows * grid.step).toBeGreaterThanOrEqual(viewport.height);
  });

  it('keeps the dot count bounded at any zoom', () => {
    const maxDots =
      (viewport.width / MIN_SCREEN_SPACING + 3) * (viewport.height / MIN_SCREEN_SPACING + 3);
    for (let zoom = MIN_ZOOM; zoom <= MAX_ZOOM; zoom += 0.05) {
      const grid = gridLayout({ x: 13, y: 7, zoom }, viewport);
      expect(grid.step).toBeGreaterThanOrEqual(MIN_SCREEN_SPACING);
      expect(grid.step).toBeLessThan(MAX_SCREEN_SPACING);
      expect(grid.columns * grid.rows).toBeLessThanOrEqual(maxDots);
      expect(grid.radius).toBeGreaterThanOrEqual(1);
      expect(grid.radius).toBeLessThanOrEqual(2.5);
    }
  });

  it('fills in dots halfway when zoomed far in', () => {
    expect(gridLayout({ x: 0, y: 0, zoom: MAX_ZOOM }, viewport).step).toBe(48);
  });

  it('thins the dots out when zoomed far out', () => {
    const grid = gridLayout({ x: 0, y: 0, zoom: MIN_ZOOM }, viewport);
    expect(grid.step).toBeCloseTo(GRID_SPACING * MIN_ZOOM * 8, 9);
  });
});
