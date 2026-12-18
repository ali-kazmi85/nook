import './jitless';
import { describe, expect, it, vi } from 'vitest';
import { presenceStateSchema } from './presence';

describe('jitless (#24)', () => {
  it('parses without ever constructing a Function', () => {
    const construct = vi.spyOn(globalThis, 'Function');
    expect(presenceStateSchema.parse({ name: 'Ada', cursor: { x: 1, y: 2 } })).toEqual({
      name: 'Ada',
      cursor: { x: 1, y: 2 },
    });
    expect(construct).not.toHaveBeenCalled();
  });
});
