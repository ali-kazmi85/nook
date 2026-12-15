import { describe, expect, it } from 'vitest';
import { initialFor, presenceLabel } from './presence';

describe('initialFor', () => {
  it('uppercases the first character', () => {
    expect(initialFor('sara')).toBe('S');
    expect(initialFor('  omar ')).toBe('O');
  });

  it('keeps multi-code-unit characters whole', () => {
    expect(initialFor('élodie')).toBe('É');
    expect(initialFor('😀 smile')).toBe('😀');
  });

  it('falls back for blank names', () => {
    expect(initialFor('   ')).toBe('?');
  });
});

describe('presenceLabel', () => {
  it('says "Just you so far" when alone', () => {
    expect(presenceLabel(1)).toBe('Just you so far');
    expect(presenceLabel(0)).toBe('Just you so far');
  });

  it('counts everyone otherwise', () => {
    expect(presenceLabel(2)).toBe('2 here');
    expect(presenceLabel(4)).toBe('4 here');
  });
});
