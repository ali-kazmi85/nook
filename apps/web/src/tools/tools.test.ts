import { describe, expect, it } from 'vitest';
import { DEFAULT_TOOL, toolById, TOOLS } from './tools';

describe('TOOLS', () => {
  it('lists the rail tools in design order', () => {
    expect(TOOLS.map(({ id }) => id)).toEqual([
      'select',
      'hand',
      'pen',
      'eraser',
      'text',
      'sticky',
      'rectangle',
      'arrow',
    ]);
  });

  it('gives every tool a unique single-letter shortcut and a cursor', () => {
    const shortcuts = TOOLS.map(({ shortcut }) => shortcut);
    expect(new Set(shortcuts).size).toBe(TOOLS.length);
    for (const tool of TOOLS) {
      expect(tool.shortcut).toMatch(/^[A-Z]$/);
      expect(tool.cursor).not.toBe('');
    }
  });

  it('uses a grab cursor for the hand tool and starts on select', () => {
    expect(toolById('hand').cursor).toBe('grab');
    expect(DEFAULT_TOOL).toBe('select');
  });
});
