import type { BoardObject, BoardObjectOf } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { segmentDistance } from './segments';
import { eraserTouches, strokesErased } from './strokeHit';

const p = (x: number, y: number) => ({ x, y });

/** A horizontal stroke from (100, 100) to (200, 100), 4 units wide. */
function stroke(overrides: Partial<BoardObjectOf<'stroke'>> = {}): BoardObjectOf<'stroke'> {
  return {
    id: 's1',
    z: 'a0',
    type: 'stroke',
    x: 100,
    y: 100,
    rotation: 0,
    points: [0, 0, 50, 0, 100, 0],
    color: 'clay',
    width: 4,
    ...overrides,
  };
}

describe('segmentDistance', () => {
  it('is zero for crossing segments', () => {
    expect(segmentDistance(p(0, -5), p(0, 5), p(-5, 0), p(5, 0))).toBe(0);
  });

  it('measures between parallel and end-to-end segments', () => {
    expect(segmentDistance(p(0, 0), p(10, 0), p(0, 3), p(10, 3))).toBe(3);
    expect(segmentDistance(p(0, 0), p(10, 0), p(13, 4), p(20, 4))).toBe(5);
  });

  it('treats a zero-length segment as a point', () => {
    expect(segmentDistance(p(5, 4), p(5, 4), p(0, 0), p(10, 0))).toBe(4);
    expect(segmentDistance(p(3, 4), p(3, 4), p(0, 0), p(0, 0))).toBe(5);
  });
});

describe('eraserTouches', () => {
  it('erases where the eraser presses on the ink', () => {
    expect(eraserTouches(stroke(), p(150, 100), p(150, 100), 0)).toBe(true);
  });

  it('reaches half the stroke width plus the tolerance, and no further', () => {
    // Half width 2 + tolerance 8 = 10 from the centre line.
    expect(eraserTouches(stroke(), p(150, 109.9), p(150, 109.9), 8)).toBe(true);
    expect(eraserTouches(stroke(), p(150, 110.1), p(150, 110.1), 8)).toBe(false);
    expect(eraserTouches(stroke(), p(209.9, 100), p(209.9, 100), 8)).toBe(true);
    expect(eraserTouches(stroke(), p(210.1, 100), p(210.1, 100), 8)).toBe(false);
  });

  it('does not erase from inside the bend of a curve', () => {
    // A U shape: the middle of the U is far from every segment, though inside its box.
    const u = stroke({ points: [0, 0, 0, 100, 100, 100, 100, 0] });
    expect(eraserTouches(u, p(150, 150), p(150, 150), 8)).toBe(false);
    expect(eraserTouches(u, p(150, 195), p(150, 195), 8)).toBe(true);
  });

  it('catches a stroke a fast drag crosses between two pointer events', () => {
    expect(eraserTouches(stroke(), p(150, 50), p(150, 150), 0)).toBe(true);
    expect(eraserTouches(stroke(), p(50, 50), p(250, 50), 8)).toBe(false);
  });

  it('follows the stroke when it has been moved and rotated', () => {
    // Turned 90° around its start (100, 100), the stroke now runs down to (100, 200).
    const turned = stroke({ rotation: 90 });
    expect(eraserTouches(turned, p(100, 180), p(100, 180), 2)).toBe(true);
    expect(eraserTouches(turned, p(180, 100), p(180, 100), 2)).toBe(false);
    const moved = stroke({ x: 500 });
    expect(eraserTouches(moved, p(550, 100), p(550, 100), 2)).toBe(true);
    expect(eraserTouches(moved, p(150, 100), p(150, 100), 2)).toBe(false);
  });

  it('erases a one-point stroke (a dot) around its point', () => {
    const dot = stroke({ points: [0, 0] });
    expect(eraserTouches(dot, p(105, 100), p(105, 100), 4)).toBe(true);
    expect(eraserTouches(dot, p(107, 100), p(107, 100), 4)).toBe(false);
  });
});

describe('strokesErased', () => {
  const note: BoardObject = {
    id: 'n1',
    z: 'a1',
    type: 'sticky',
    x: 100,
    y: 50,
    w: 200,
    h: 200,
    rotation: 0,
    text: '',
    color: 'butter',
    fontSize: 16,
  };
  const rect: BoardObject = {
    id: 'r1',
    z: 'a2',
    type: 'rect',
    x: 100,
    y: 50,
    w: 200,
    h: 200,
    rotation: 0,
    text: '',
    color: 'ink',
    dashed: false,
  };

  it('returns every stroke the sweep touches, and only strokes', () => {
    const a = stroke({ id: 'a' });
    const b = stroke({ id: 'b', y: 140 });
    const far = stroke({ id: 'far', y: 900 });
    const objects = [note, a, rect, b, far];
    expect(strokesErased(objects, p(150, 80), p(150, 160), 4)).toEqual(['a', 'b']);
  });

  it('erases nothing over a note or shape without strokes', () => {
    expect(strokesErased([note, rect], p(150, 150), p(160, 150), 8)).toEqual([]);
  });
});
