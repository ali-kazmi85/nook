import type { BoardObject } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { OUTLINE_GAP, outlineBox, outlinePoint, outlineTopRight } from './remoteOutline';

const note: BoardObject = {
  id: 'n',
  type: 'sticky',
  x: 100,
  y: 50,
  w: 200,
  h: 100,
  rotation: 90,
  z: 'a0',
  text: '',
  color: 'butter',
  fontSize: 16,
};

/** Points either side of the origin, so its box has non-zero offsets. */
const arrow: BoardObject = {
  id: 'a',
  type: 'arrow',
  x: 10,
  y: 20,
  rotation: 0,
  z: 'a1',
  points: [-20, -10, 80, 40],
  color: 'ink',
  dashed: false,
  startArrowhead: false,
  endArrowhead: true,
};

const rounded = ({ x, y }: { x: number; y: number }) => ({
  x: Math.round(x * 1000) / 1000,
  y: Math.round(y * 1000) / 1000,
});

/** The outline's four corners in the world: top-left, top-right, bottom-right, bottom-left. */
function corners(object: BoardObject, zoom: number) {
  const box = outlineBox(object, zoom);
  return [
    { x: 0, y: 0 },
    { x: box.width, y: 0 },
    { x: box.width, y: box.height },
    { x: 0, y: box.height },
  ].map((local) => rounded(outlinePoint(box, local)));
}

describe('outlineBox', () => {
  it('surrounds a turned note by the gap on every side, turning with it', () => {
    const g = OUTLINE_GAP;
    // Turned 90° around its top-left (100, 50): its top edge now runs down from there.
    expect(corners(note, 1)).toEqual([
      { x: 100 + g, y: 50 - g },
      { x: 100 + g, y: 50 + 200 + g },
      { x: 100 - 100 - g, y: 50 + 200 + g },
      { x: 100 - 100 - g, y: 50 - g },
    ]);
  });

  it('surrounds an arrow’s points, whose box starts off its origin, by the gap at this zoom', () => {
    // At 200%, the 4px gap is 2 world units.
    expect(corners(arrow, 2)).toEqual([
      { x: -10 - 2, y: 10 - 2 },
      { x: 90 + 2, y: 10 - 2 },
      { x: 90 + 2, y: 60 + 2 },
      { x: -10 - 2, y: 60 + 2 },
    ]);
  });
});

describe('outlineTopRight', () => {
  it('is the outline’s own top-right corner, turned with the object', () => {
    const turned = { ...note, rotation: 30 };
    const box = outlineBox(turned, 1);
    expect(outlineTopRight(turned, 1)).toEqual(outlinePoint(box, { x: box.width, y: 0 }));
    expect(rounded(outlineTopRight(note, 1))).toEqual({ x: 104, y: 254 });
    expect(rounded(outlineTopRight(arrow, 2))).toEqual({ x: 92, y: 8 });
  });
});
