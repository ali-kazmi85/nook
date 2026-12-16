import type { BoardObject } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { cachedObjectBounds, contentBounds, intersects, objectBounds } from './bounds';

const base = { id: 'a', z: 'a0', rotation: 0 } as const;

const sticky: BoardObject = {
  ...base,
  type: 'sticky',
  x: 100,
  y: 50,
  w: 200,
  h: 100,
  text: '',
  color: 'butter',
  fontSize: 16,
};

describe('objectBounds', () => {
  it('is the box of an unrotated object', () => {
    expect(objectBounds(sticky)).toEqual({ minX: 100, minY: 50, maxX: 300, maxY: 150 });
  });

  it('includes rotation around the object origin', () => {
    const b = objectBounds({ ...sticky, rotation: 90 });
    expect(b.minX).toBeCloseTo(0, 9);
    expect(b.maxX).toBeCloseTo(100, 9);
    expect(b.minY).toBeCloseTo(50, 9);
    expect(b.maxY).toBeCloseTo(250, 9);
  });

  it('uses the points of a stroke, padded by its outline at full pen pressure', () => {
    const stroke: BoardObject = {
      ...base,
      type: 'stroke',
      x: 10,
      y: 20,
      points: [0, 0, 30, -10, 50, 40],
      color: 'ink',
      width: 4,
    };
    // perfect-freehand reaches 0.75 × width from the centre line at full pressure.
    expect(objectBounds(stroke)).toEqual({ minX: 7, minY: 7, maxX: 63, maxY: 63 });
  });

  it('leaves room for arrowheads', () => {
    const arrow: BoardObject = {
      ...base,
      type: 'arrow',
      x: 0,
      y: 0,
      points: [0, 0, 100, 0],
      color: 'ink',
      dashed: false,
      startArrowhead: false,
      endArrowhead: true,
    };
    const b = objectBounds(arrow);
    expect(b.maxX).toBeGreaterThan(100);
    expect(b.minY).toBeLessThan(0);
  });
});

describe('cachedObjectBounds', () => {
  it('measures each object once and again after it changes', () => {
    const first = cachedObjectBounds(sticky);
    expect(first).toEqual(objectBounds(sticky));
    expect(cachedObjectBounds(sticky)).toBe(first);
    const moved = { ...sticky, x: 0 };
    expect(cachedObjectBounds(moved)).not.toBe(first);
    expect(cachedObjectBounds(moved).minX).toBe(0);
  });
});

describe('contentBounds', () => {
  it('is null for an empty board', () => {
    expect(contentBounds([])).toBeNull();
  });

  it('is the union of all objects', () => {
    const other: BoardObject = { ...sticky, id: 'b', x: -500, y: 400, w: 50, h: 50 };
    expect(contentBounds([sticky, other])).toEqual({
      minX: -500,
      minY: 50,
      maxX: 300,
      maxY: 450,
    });
  });
});

describe('intersects', () => {
  const box = { minX: 0, minY: 0, maxX: 10, maxY: 10 };

  it('detects overlap, touching edges included', () => {
    expect(intersects(box, { minX: 5, minY: 5, maxX: 20, maxY: 20 })).toBe(true);
    expect(intersects(box, { minX: 10, minY: 0, maxX: 20, maxY: 10 })).toBe(true);
  });

  it('rejects disjoint boxes', () => {
    expect(intersects(box, { minX: 11, minY: 0, maxX: 20, maxY: 10 })).toBe(false);
    expect(intersects(box, { minX: 0, minY: -20, maxX: 10, maxY: -1 })).toBe(false);
  });
});
