import { describe, expect, it } from 'vitest';
import { FamilyLoads, fontFamilyOf, loadsFamily } from './useFontsVersion';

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

describe('FamilyLoads', () => {
  it('counts each face of the family once, however often it is reported', () => {
    const latin = { family: '"Inter Variable"' };
    const latinExt = { family: 'Inter Variable' };
    const loads = new FamilyLoads<{ family: string }>('Inter Variable');
    // The load() promise, then the loadingdone event, for the same face.
    expect(loads.add([latin])).toBe(true);
    expect(loads.add([latin])).toBe(false);
    // A later subset of the same family is a new load.
    expect(loads.add([latin, latinExt])).toBe(true);
  });

  it('ignores faces of other families', () => {
    const loads = new FamilyLoads<{ family: string }>('Inter Variable');
    expect(loads.add([{ family: 'Fraunces Variable' }])).toBe(false);
    expect(loads.add([])).toBe(false);
  });
});
