import { describe, expect, it } from 'vitest';
import {
  clampZoom,
  fitBounds,
  FIT_PADDING,
  INITIAL_CAMERA,
  MAX_ZOOM,
  MIN_ZOOM,
  overlayTransform,
  panBy,
  screenToWorld,
  steppedZoom,
  visibleWorldBounds,
  wheelZoomFactor,
  worldToScreen,
  zoomAt,
  zoomLabel,
  type Camera,
} from './camera';

const viewport = { width: 1200, height: 800 };

describe('screen and world transforms', () => {
  it('are identical at the initial camera', () => {
    expect(screenToWorld(INITIAL_CAMERA, { x: 30, y: 40 })).toEqual({ x: 30, y: 40 });
    expect(worldToScreen(INITIAL_CAMERA, { x: 30, y: 40 })).toEqual({ x: 30, y: 40 });
  });

  it('apply pan and zoom', () => {
    const camera: Camera = { x: 100, y: -50, zoom: 2 };
    expect(worldToScreen(camera, { x: 10, y: 20 })).toEqual({ x: 120, y: -10 });
    expect(screenToWorld(camera, { x: 120, y: -10 })).toEqual({ x: 10, y: 20 });
  });

  it('round-trip', () => {
    const camera: Camera = { x: -333.3, y: 71.25, zoom: 0.37 };
    const point = { x: 512.5, y: -88 };
    const back = screenToWorld(camera, worldToScreen(camera, point));
    expect(back.x).toBeCloseTo(point.x, 9);
    expect(back.y).toBeCloseTo(point.y, 9);
  });

  it('panBy moves the camera by screen pixels', () => {
    expect(panBy({ x: 10, y: 20, zoom: 3 }, -5, 7)).toEqual({ x: 5, y: 27, zoom: 3 });
  });
});

describe('zoom', () => {
  it('is clamped to 10%–400%', () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(99)).toBe(MAX_ZOOM);
    expect(clampZoom(1.5)).toBe(1.5);
    expect(MIN_ZOOM).toBe(0.1);
    expect(MAX_ZOOM).toBe(4);
  });

  it('keeps the world point under the anchor fixed', () => {
    const camera: Camera = { x: 40, y: -60, zoom: 0.8 };
    const anchor = { x: 300, y: 220 };
    const before = screenToWorld(camera, anchor);
    const next = zoomAt(camera, anchor, 2.2);
    expect(next.zoom).toBe(2.2);
    const after = screenToWorld(next, anchor);
    expect(after.x).toBeCloseTo(before.x, 9);
    expect(after.y).toBeCloseTo(before.y, 9);
  });

  it('keeps the anchor fixed when the zoom is clamped', () => {
    const camera: Camera = { x: 0, y: 0, zoom: 3 };
    const anchor = { x: 500, y: 400 };
    const next = zoomAt(camera, anchor, 10);
    expect(next.zoom).toBe(MAX_ZOOM);
    expect(worldToScreen(next, screenToWorld(camera, anchor))).toEqual(anchor);
  });

  it('turns wheel deltas into a bounded factor', () => {
    expect(wheelZoomFactor(0)).toBe(1);
    expect(wheelZoomFactor(-10)).toBeGreaterThan(1);
    expect(wheelZoomFactor(10)).toBeLessThan(1);
    expect(wheelZoomFactor(-10) * wheelZoomFactor(10)).toBeCloseTo(1, 9);
    expect(wheelZoomFactor(-1000)).toBe(wheelZoomFactor(-25));
    expect(wheelZoomFactor(-100)).toBeLessThan(1.3);
    expect(wheelZoomFactor(100)).toBeGreaterThan(1 / 1.3);
  });

  it('steps through the button stops', () => {
    expect(steppedZoom(1, 1)).toBe(1.25);
    expect(steppedZoom(1, -1)).toBe(0.75);
    expect(steppedZoom(1.1, 1)).toBe(1.25);
    expect(steppedZoom(1.1, -1)).toBe(1);
    expect(steppedZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(steppedZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
  });

  it('labels the zoom as a whole percentage', () => {
    expect(zoomLabel(1)).toBe('100%');
    expect(zoomLabel(0.333)).toBe('33%');
    expect(zoomLabel(4)).toBe('400%');
  });
});

describe('visibleWorldBounds', () => {
  it('is the viewport mapped into world space', () => {
    expect(visibleWorldBounds({ x: -100, y: 50, zoom: 2 }, viewport)).toEqual({
      minX: 50,
      minY: -25,
      maxX: 650,
      maxY: 375,
    });
  });
});

describe('fitBounds', () => {
  const content = { minX: 1000, minY: -400, maxX: 5000, maxY: 1600 };

  it('centers the content inside the padded viewport', () => {
    const camera = fitBounds(content, viewport);
    const topLeft = worldToScreen(camera, { x: content.minX, y: content.minY });
    const bottomRight = worldToScreen(camera, { x: content.maxX, y: content.maxY });
    expect(topLeft.x).toBeGreaterThanOrEqual(FIT_PADDING - 1e-9);
    expect(topLeft.y).toBeGreaterThanOrEqual(FIT_PADDING - 1e-9);
    expect(bottomRight.x).toBeLessThanOrEqual(viewport.width - FIT_PADDING + 1e-9);
    expect(bottomRight.y).toBeLessThanOrEqual(viewport.height - FIT_PADDING + 1e-9);
    expect((topLeft.x + bottomRight.x) / 2).toBeCloseTo(viewport.width / 2, 9);
    expect((topLeft.y + bottomRight.y) / 2).toBeCloseTo(viewport.height / 2, 9);
  });

  it('fills the limiting dimension', () => {
    const camera = fitBounds(content, viewport);
    expect(camera.zoom).toBeCloseTo((viewport.width - FIT_PADDING * 2) / 4000, 9);
  });

  it('never zooms in past 100%', () => {
    const camera = fitBounds({ minX: 10, minY: 10, maxX: 60, maxY: 40 }, viewport);
    expect(camera.zoom).toBe(1);
    expect(worldToScreen(camera, { x: 35, y: 25 })).toEqual({ x: 600, y: 400 });
  });

  it('never zooms out past 10%', () => {
    const camera = fitBounds({ minX: 0, minY: 0, maxX: 1e6, maxY: 10 }, viewport);
    expect(camera.zoom).toBe(MIN_ZOOM);
  });

  it('handles a zero-size box', () => {
    const camera = fitBounds({ minX: 5, minY: 5, maxX: 5, maxY: 5 }, viewport);
    expect(camera.zoom).toBe(1);
    expect(Number.isFinite(camera.x) && Number.isFinite(camera.y)).toBe(true);
  });
});

describe('overlayTransform', () => {
  it('places the overlay at the object on screen, rotated, then scaled by the zoom', () => {
    const camera: Camera = { x: 40, y: -20, zoom: 1.5 };
    expect(overlayTransform(camera, { x: 100, y: 200, rotation: -1.5 })).toBe(
      'translate(190px, 280px) rotate(-1.5deg) scale(1.5)',
    );
  });

  it('is a plain translation at 100% with no rotation', () => {
    expect(overlayTransform(INITIAL_CAMERA, { x: 10, y: 20, rotation: 0 })).toBe(
      'translate(10px, 20px) rotate(0deg) scale(1)',
    );
  });
});
