import { describe, expect, it } from 'vitest';
import { coversAny, parseUnicodeRange, resolveFontUrl } from './fontFaces';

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

describe('resolveFontUrl', () => {
  const page = 'https://nook.example/b/design-sync';

  it('resolves a relative url() against its stylesheet', () => {
    expect(resolveFontUrl('./files/inter.woff2', 'https://nook.example/assets/x.css', page)).toBe(
      'https://nook.example/assets/files/inter.woff2',
    );
    expect(resolveFontUrl('inter.woff2', 'https://nook.example/assets/x.css', page)).toBe(
      'https://nook.example/assets/inter.woff2',
    );
  });

  it('resolves an inline sheet’s relative url() against the page', () => {
    expect(resolveFontUrl('inter.woff2', null, page)).toBe('https://nook.example/b/inter.woff2');
  });

  it('leaves absolute and data: URLs as they are', () => {
    const sheet = 'https://nook.example/assets/x.css';
    expect(resolveFontUrl('/assets/inter-abc.woff2', sheet, page)).toBe(
      'https://nook.example/assets/inter-abc.woff2',
    );
    expect(resolveFontUrl('https://cdn.example/inter.woff2', sheet, page)).toBe(
      'https://cdn.example/inter.woff2',
    );
    expect(resolveFontUrl('data:font/woff2;base64,AAAA', sheet, page)).toBe(
      'data:font/woff2;base64,AAAA',
    );
  });
});
