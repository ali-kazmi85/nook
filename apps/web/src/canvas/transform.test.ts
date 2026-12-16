import type { BoardObject } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import {
  applyNodeTransform,
  canResize,
  geometryPatch,
  idsInMarquee,
  moveObject,
  proxyBox,
} from './transform';

const note: BoardObject = {
  id: 'n',
  type: 'sticky',
  x: 10,
  y: 20,
  w: 200,
  h: 100,
  rotation: 5,
  z: 'a0',
  text: '',
  color: 'butter',
  fontSize: 16,
};

const arrow: BoardObject = {
  id: 'a',
  type: 'arrow',
  x: 100,
  y: 100,
  rotation: 0,
  z: 'a1',
  points: [0, 0, 80, 0],
  color: 'ink',
  dashed: false,
  startArrowhead: false,
  endArrowhead: true,
};

const stroke: BoardObject = {
  id: 's',
  type: 'stroke',
  x: 0,
  y: 0,
  rotation: 0,
  z: 'a2',
  points: [10, 10, 30, 50],
  color: 'clay',
  width: 4,
};

describe('proxyBox', () => {
  it('is the box itself for boxed objects', () => {
    expect(proxyBox(note)).toEqual({
      x: 10,
      y: 20,
      rotation: 5,
      width: 200,
      height: 100,
      offsetX: 0,
      offsetY: 0,
    });
  });

  it('wraps the points, at least 16 units across, offset to their corner', () => {
    expect(proxyBox(stroke)).toMatchObject({ width: 20, height: 40, offsetX: -10, offsetY: -10 });
    // A flat arrow still gets a box tall enough to grab, centred on it.
    expect(proxyBox(arrow)).toMatchObject({ width: 80, height: 16, offsetX: 0, offsetY: 8 });
  });
});

describe('applyNodeTransform', () => {
  it('moves, turns and resizes a boxed object', () => {
    const node = { x: 1, y: 2, rotation: 30, scaleX: 1.5, scaleY: 0.5 };
    expect(applyNodeTransform(note, node)).toMatchObject({
      x: 1,
      y: 2,
      rotation: 30,
      w: 300,
      h: 50,
    });
  });

  it('scales the points of lines and arrows', () => {
    const node = { x: 100, y: 100, rotation: 0, scaleX: 2, scaleY: 3 };
    expect(applyNodeTransform(arrow, node)).toMatchObject({ points: [0, 0, 160, 0] });
  });

  it('never resizes a stroke, only moves and turns it', () => {
    expect(canResize(stroke)).toBe(false);
    const node = { x: 5, y: 6, rotation: 90, scaleX: 2, scaleY: 2 };
    expect(applyNodeTransform(stroke, node)).toEqual({ ...stroke, x: 5, y: 6, rotation: 90 });
  });
});

describe('geometryPatch', () => {
  it('holds only the geometry that changed', () => {
    expect(geometryPatch(note, moveObject(note, 5, 0))).toEqual({ x: 15 });
    expect(geometryPatch(note, { ...note, w: 250, rotation: 0 })).toEqual({ w: 250, rotation: 0 });
    expect(geometryPatch(arrow, { ...arrow, points: [0, 0, 80, 0] })).toEqual({});
    expect(geometryPatch(arrow, { ...arrow, points: [0, 0, 90, 0] })).toEqual({
      points: [0, 0, 90, 0],
    });
  });
});

describe('idsInMarquee', () => {
  it('picks the objects whose bounds touch the marquee', () => {
    const objects = [note, arrow, stroke];
    expect(idsInMarquee(objects, { minX: 0, minY: 0, maxX: 15, maxY: 15 })).toEqual(['s']);
    expect(idsInMarquee(objects, { minX: 150, minY: 90, maxX: 160, maxY: 95 })).toEqual(['n', 'a']);
    expect(idsInMarquee(objects, { minX: 500, minY: 500, maxX: 600, maxY: 600 })).toEqual([]);
  });
});
