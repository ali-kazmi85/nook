import { describe, expect, it } from 'vitest';
import { fontFamilyOf, loadsFamily } from './useFontsVersion';

describe('fontFamilyOf', () => {
  it('reads the first family of a font shorthand without quotes', () => {
    expect(fontFamilyOf("400 16px 'Inter Variable'")).toBe('Inter Variable');
    expect(fontFamilyOf('16px "Inter Variable", system-ui')).toBe('Inter Variable');
    expect(fontFamilyOf('italic 500 19.5px Fraunces')).toBe('Fraunces');
  });
});

describe('loadsFamily', () => {
  it('matches the family, quoted or not', () => {
    expect(loadsFamily([{ family: 'Inter Variable' }], 'Inter Variable')).toBe(true);
    expect(loadsFamily([{ family: '"Inter Variable"' }], 'Inter Variable')).toBe(true);
  });

  it('ignores other fonts and empty loads', () => {
    expect(loadsFamily([{ family: 'Fraunces Variable' }], 'Inter Variable')).toBe(false);
    expect(loadsFamily([], 'Inter Variable')).toBe(false);
  });
});
