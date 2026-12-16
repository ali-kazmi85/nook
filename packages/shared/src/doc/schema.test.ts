import { describe, expect, it } from 'vitest';
import { MAX_STROKE_POINTS, MAX_TEXT_LENGTH } from './limits';
import { boardObjectSchema, OBJECT_TYPES } from './schema';
import { newObjects } from './testFixtures';

const withIds = (object: object) => ({ ...object, id: 'abc_123-XYZ', z: 'a0' });

describe('boardObjectSchema', () => {
  it.each(OBJECT_TYPES)('accepts a valid %s', (type) => {
    expect(boardObjectSchema.safeParse(withIds(newObjects[type])).success).toBe(true);
  });

  it.each([
    ['an unknown type', { ...newObjects.rect, type: 'image' }],
    ['a note color on a shape', { ...newObjects.rect, color: 'butter' }],
    ['an ink color on a sticky', { ...newObjects.sticky, color: 'ink' }],
    ['a raw hex color', { ...newObjects.stroke, color: '#000000' }],
    ['an unknown prop', { ...newObjects.rect, fill: 'red' }],
    ['a missing prop', { ...newObjects.arrow, endArrowhead: undefined }],
    ['a non-finite coordinate', { ...newObjects.sticky, x: Number.POSITIVE_INFINITY }],
    ['NaN', { ...newObjects.sticky, y: Number.NaN }],
    ['a zero width', { ...newObjects.rect, w: 0 }],
    ['an odd number of point values', { ...newObjects.stroke, points: [0, 0, 1] }],
    ['a line with one point', { ...newObjects.line, points: [0, 0] }],
    ['a stroke with no points', { ...newObjects.stroke, points: [] }],
    ['a zero stroke width', { ...newObjects.stroke, width: 0 }],
    ['pressure for fewer points than the stroke has', { ...newObjects.stroke, pressure: [0.5] }],
    ['pressure above 1', { ...newObjects.stroke, pressure: [0.5, 1.5, 0.5] }],
  ])('rejects %s', (_, object) => {
    expect(boardObjectSchema.safeParse(withIds(object)).success).toBe(false);
  });

  it('accepts a stroke with one pen pressure value per point', () => {
    const stroke = withIds({ ...newObjects.stroke, pressure: [0, 0.4, 1] });
    expect(boardObjectSchema.safeParse(stroke).success).toBe(true);
  });

  it(`allows ${MAX_STROKE_POINTS} stroke points and no more (ADR-007)`, () => {
    const points = (n: number) => Array.from({ length: n * 2 }, (_, i) => i);
    const stroke = (n: number) => withIds({ ...newObjects.stroke, points: points(n) });
    expect(boardObjectSchema.safeParse(stroke(MAX_STROKE_POINTS)).success).toBe(true);
    expect(boardObjectSchema.safeParse(stroke(MAX_STROKE_POINTS + 1)).success).toBe(false);
  });

  it(`allows ${MAX_TEXT_LENGTH} characters of text and no more (ADR-007)`, () => {
    const note = (n: number) => withIds({ ...newObjects.sticky, text: 'x'.repeat(n) });
    expect(boardObjectSchema.safeParse(note(MAX_TEXT_LENGTH)).success).toBe(true);
    expect(boardObjectSchema.safeParse(note(MAX_TEXT_LENGTH + 1)).success).toBe(false);
  });

  it.each(['', 'a', 'a0 ', 'a/0', 'x'.repeat(129)])('rejects z key %j', (z) => {
    expect(boardObjectSchema.safeParse({ ...withIds(newObjects.rect), z }).success).toBe(false);
  });

  it.each(['', 'has space', 'a/b', 'x'.repeat(65)])('rejects id %j', (id) => {
    expect(boardObjectSchema.safeParse({ ...withIds(newObjects.rect), id }).success).toBe(false);
  });
});
