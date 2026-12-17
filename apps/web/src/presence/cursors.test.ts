import { participantColors } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { CURSOR_EASING_MS, easeToward, remoteCursors } from './cursors';
import type { RemotePresence } from './participants';

const [, sage, blue] = participantColors;

const remote = (overrides: Partial<RemotePresence>): RemotePresence => ({
  clientId: 1,
  participantId: 'p-ada',
  name: 'Ada',
  color: sage,
  cursor: { x: 10, y: 20 },
  ...overrides,
});

describe('remoteCursors', () => {
  it('lists others whose pointer is on the canvas, with their name and color', () => {
    const cursors = remoteCursors(
      [
        remote({}),
        remote({ clientId: 2, participantId: 'p-bo', name: 'Bo', color: blue, cursor: null }),
      ],
      'p-me',
    );
    expect(cursors).toEqual([{ clientId: 1, name: 'Ada', color: sage, at: { x: 10, y: 20 } }]);
  });

  it('leaves out this participant’s own other tabs', () => {
    expect(remoteCursors([remote({ participantId: 'p-me' })], 'p-me')).toEqual([]);
    expect(remoteCursors([remote({ participantId: 'p-me' })], null)).toHaveLength(1);
  });
});

describe('easeToward', () => {
  const from = { x: 0, y: 0 };
  const to = { x: 100, y: -50 };

  it('moves part of the way each frame, more the longer the frame', () => {
    const short = easeToward(from, to, 8);
    const long = easeToward(from, to, 32);
    expect(short.x).toBeGreaterThan(0);
    expect(short.x).toBeLessThan(long.x);
    expect(long.x).toBeLessThan(100);
    // Along the straight line between the two.
    expect(long.y / long.x).toBeCloseTo(-0.5);
  });

  it('covers most of a 15 Hz gap before the next position arrives', () => {
    const next = easeToward(from, to, 1000 / 15);
    expect(next.x).toBeGreaterThan(75);
    expect(CURSOR_EASING_MS).toBeLessThan(1000 / 15);
  });

  it('lands exactly on the target once close, so animation can stop', () => {
    let at = from;
    for (let frame = 0; frame < 60 && at !== to; frame++) at = easeToward(at, to, 16);
    expect(at).toBe(to);
  });

  it('stays put for a zero or negative frame time', () => {
    expect(easeToward(from, to, 0)).toEqual(from);
    expect(easeToward(from, to, -5)).toEqual(from);
  });
});
