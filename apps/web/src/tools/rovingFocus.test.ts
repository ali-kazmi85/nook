import { describe, expect, it } from 'vitest';
import { rovingTarget } from './rovingFocus';

describe('rovingTarget', () => {
  it('steps with the arrow keys and wraps at the ends', () => {
    expect(rovingTarget('ArrowDown', 0, 10)).toBe(1);
    expect(rovingTarget('ArrowRight', 9, 10)).toBe(0);
    expect(rovingTarget('ArrowUp', 3, 10)).toBe(2);
    expect(rovingTarget('ArrowLeft', 0, 10)).toBe(9);
  });

  it('jumps to the ends with Home and End', () => {
    expect(rovingTarget('Home', 5, 10)).toBe(0);
    expect(rovingTarget('End', 5, 10)).toBe(9);
  });

  it('ignores other keys and empty toolbars', () => {
    expect(rovingTarget('Enter', 2, 10)).toBeNull();
    expect(rovingTarget('ArrowDown', 0, 0)).toBeNull();
  });
});
