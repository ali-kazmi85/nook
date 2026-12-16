import { describe, expect, it } from 'vitest';
import { createListStabilizer } from './stableList';

describe('createListStabilizer', () => {
  const a = { id: 'a' };
  const b = { id: 'b' };

  it('keeps the previous array while the items are the same', () => {
    const stable = createListStabilizer<{ id: string }>();
    const first = stable([a, b]);
    expect(stable([a, b])).toBe(first);
  });

  it('takes the new array when items, their order or their count change', () => {
    const stable = createListStabilizer<{ id: string }>();
    const first = stable([a, b]);
    const swapped = stable([b, a]);
    expect(swapped).not.toBe(first);
    expect(swapped).toEqual([b, a]);
    expect(stable([b])).toEqual([b]);
    expect(stable([b, { id: 'a' }])).toEqual([b, { id: 'a' }]);
  });
});
