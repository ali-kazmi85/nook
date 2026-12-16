import { describe, expect, it } from 'vitest';
import { screenToWorld, type Camera, type Point } from './camera';
import type { WheelInput } from './gestures';
import { ZoomInputs, type CameraTransform } from './zoomInputs';

const start: Camera = { x: 30, y: -20, zoom: 1 };

/** Applies transforms the way `setCamera` would. */
function cameraAfter(transforms: (CameraTransform | null)[], camera = start): Camera {
  return transforms.reduce((current, t) => (t ? t(current) : current), camera);
}

const ctrlWheel = (deltaY: number): WheelInput => ({
  deltaX: 0,
  deltaY,
  deltaMode: 0,
  ctrlKey: true,
  metaKey: false,
});

function expectAnchored(before: Camera, after: Camera, anchor: Point) {
  const a = screenToWorld(before, anchor);
  const b = screenToWorld(after, anchor);
  expect(b.x).toBeCloseTo(a.x, 9);
  expect(b.y).toBeCloseTo(a.y, 9);
}

describe('ZoomInputs: touch pinch on iOS/iPadOS Safari (pointer + gesture events)', () => {
  /** Fingers spread symmetrically around (200, 150): 100px apart, then `spread` apart. */
  function interleavedPinch(inputs: ZoomInputs, spreads: number[]) {
    const transforms: (CameraTransform | null)[] = [];
    const mid = { x: 200, y: 150 };
    inputs.touchDown(1, { x: mid.x - 50, y: mid.y });
    inputs.touchDown(2, { x: mid.x + 50, y: mid.y });
    inputs.gestureStart(start.zoom, mid);
    for (const spread of spreads) {
      transforms.push(inputs.touchMove(1, { x: mid.x - spread / 2, y: mid.y }));
      transforms.push(inputs.gestureChange(spread / 100));
      transforms.push(inputs.touchMove(2, { x: mid.x + spread / 2, y: mid.y }));
      transforms.push(inputs.gestureChange(spread / 100));
    }
    return transforms;
  }

  it('zooms once, by the finger distance, with the midpoint kept', () => {
    const inputs = new ZoomInputs();
    const transforms = interleavedPinch(inputs, [120, 160, 200]);
    const after = cameraAfter(transforms);
    expect(after.zoom).toBeCloseTo(2, 9);
    expectAnchored(start, after, { x: 200, y: 150 });
  });

  it('never applies a gesture change while touches are down', () => {
    const inputs = new ZoomInputs();
    inputs.touchDown(1, { x: 0, y: 0 });
    inputs.gestureStart(1, { x: 0, y: 0 });
    expect(inputs.gestureChange(3)).toBeNull();
  });

  it('ignores the rest of that gesture after the fingers lift', () => {
    const inputs = new ZoomInputs();
    const transforms = interleavedPinch(inputs, [200]);
    inputs.touchUp(1);
    inputs.touchUp(2);
    transforms.push(inputs.gestureChange(2));
    expect(cameraAfter(transforms).zoom).toBeCloseTo(2, 9);
    inputs.gestureEnd();
  });

  it('zooms steadily: each step only moves forward', () => {
    const inputs = new ZoomInputs();
    const spreads = [110, 120, 130, 140, 150];
    const transforms = interleavedPinch(inputs, spreads);
    let camera = start;
    const zooms: number[] = [];
    for (const t of transforms) {
      if (!t) continue;
      camera = t(camera);
      zooms.push(camera.zoom);
    }
    expect(zooms).toEqual([...zooms].sort((a, b) => a - b));
    expect(camera.zoom).toBeCloseTo(1.5, 9);
  });
});

describe('ZoomInputs: trackpad pinch on macOS Safari (gesture + ctrl+wheel events)', () => {
  it('lets the gesture own the zoom and ignores ctrl+wheel meanwhile', () => {
    const inputs = new ZoomInputs();
    const anchor = { x: 500, y: 300 };
    inputs.gestureStart(start.zoom, anchor);
    const transforms = [
      inputs.wheel(ctrlWheel(-10), anchor),
      inputs.gestureChange(1.2),
      inputs.wheel(ctrlWheel(-10), anchor),
      inputs.gestureChange(1.5),
      inputs.wheel(ctrlWheel(-10), anchor),
    ];
    inputs.gestureEnd();
    const after = cameraAfter(transforms);
    expect(after.zoom).toBeCloseTo(1.5, 9);
    expectAnchored(start, after, anchor);
  });

  it('still pans with a plain wheel during the gesture', () => {
    const inputs = new ZoomInputs();
    inputs.gestureStart(1, { x: 0, y: 0 });
    const pan = inputs.wheel({ ...ctrlWheel(40), ctrlKey: false }, { x: 0, y: 0 });
    expect(cameraAfter([pan])).toEqual({ ...start, y: start.y - 40 });
  });

  it('takes ctrl+wheel again once the gesture ends', () => {
    const inputs = new ZoomInputs();
    inputs.gestureStart(1, { x: 0, y: 0 });
    inputs.gestureEnd();
    expect(cameraAfter([inputs.wheel(ctrlWheel(-10), { x: 0, y: 0 })]).zoom).toBeGreaterThan(1);
  });
});

describe('ZoomInputs: single sources', () => {
  it('zooms from a gesture alone (desktop Safari without ctrl+wheel)', () => {
    const inputs = new ZoomInputs();
    const anchor = { x: 100, y: 100 };
    inputs.gestureStart(start.zoom, anchor);
    const after = cameraAfter([inputs.gestureChange(0.5)]);
    expect(after.zoom).toBeCloseTo(0.5, 9);
    expectAnchored(start, after, anchor);
  });

  it('ignores gesture changes without a start', () => {
    expect(new ZoomInputs().gestureChange(2)).toBeNull();
  });

  it('does not pinch with one finger', () => {
    const inputs = new ZoomInputs();
    inputs.touchDown(1, { x: 0, y: 0 });
    expect(inputs.touchMove(1, { x: 10, y: 0 })).toBeNull();
    expect(inputs.touchMove(9, { x: 10, y: 0 })).toBeNull();
  });
});
