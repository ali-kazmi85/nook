import type { BoardObject } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { hitsObject, objectAt } from './hitTest';

const sticky = (id: string, z: string, rotation = 0): BoardObject => ({
  id,
  z,
  rotation,
  type: 'sticky',
  x: 100,
  y: 100,
  w: 200,
  h: 200,
  text: '',
  color: 'butter',
  fontSize: 16,
});

const line: BoardObject = {
  id: 'l',
  z: 'a5',
  rotation: 0,
  type: 'line',
  x: 0,
  y: 0,
  points: [0, 0, 50, 50],
  color: 'ink',
  dashed: false,
};

describe('hitsObject', () => {
  it('hits inside an unrotated box, edges included', () => {
    expect(hitsObject(sticky('a', 'a0'), { x: 150, y: 150 })).toBe(true);
    expect(hitsObject(sticky('a', 'a0'), { x: 300, y: 300 })).toBe(true);
    expect(hitsObject(sticky('a', 'a0'), { x: 301, y: 150 })).toBe(false);
  });

  it('follows the rotation around the object origin', () => {
    const turned = sticky('a', 'a0', 90);
    // Rotated 90° about (100, 100), the box spans x -100..100, y 100..300.
    expect(hitsObject(turned, { x: 0, y: 200 })).toBe(true);
    expect(hitsObject(turned, { x: 200, y: 200 })).toBe(false);
  });

  it('uses the bounds of lines and strokes', () => {
    expect(hitsObject(line, { x: 25, y: 25 })).toBe(true);
    expect(hitsObject(line, { x: 100, y: 100 })).toBe(false);
  });
});

describe('objectAt', () => {
  it('returns the topmost object under the point', () => {
    const back = sticky('back', 'a0');
    const front = sticky('front', 'a1');
    expect(objectAt([back, front], { x: 150, y: 150 })?.id).toBe('front');
  });

  it('returns null on empty canvas', () => {
    expect(objectAt([sticky('a', 'a0')], { x: 0, y: 0 })).toBeNull();
    expect(objectAt([], { x: 0, y: 0 })).toBeNull();
  });
});
