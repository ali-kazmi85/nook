import { describe, expect, it } from 'vitest';
import { coversAny, parseUnicodeRange } from './fontFaces';

describe('parseUnicodeRange', () => {
  it('reads single code points, ranges and wildcards', () => {
    expect(parseUnicodeRange('U+0000-00FF, U+0131,U+4??')).toEqual([
      [0, 0xff],
      [0x131, 0x131],
      [0x400, 0x4ff],
    ]);
  });

  it('skips anything else', () => {
    expect(parseUnicodeRange('nonsense, U+20AC')).toEqual([[0x20ac, 0x20ac]]);
  });
});

describe('coversAny', () => {
  const latin = parseUnicodeRange('U+0000-00FF');
  it('is true when one character is in a range', () => {
    expect(coversAny(latin, 'Привет a')).toBe(true);
  });

  it('is false when none is', () => {
    expect(coversAny(latin, 'Привет')).toBe(false);
    expect(coversAny(latin, '')).toBe(false);
  });

  it('reads astral characters as one code point', () => {
    expect(coversAny([[0x1f600, 0x1f600]], '😀')).toBe(true);
  });
});
