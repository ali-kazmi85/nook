import { describe, expect, it } from 'vitest';
import { MAX_PRESENCE_STATE_BYTES, parsePresenceState } from './presence';

describe('parsePresenceState', () => {
  it('accepts a typical presence state, extra fields, and null (left)', () => {
    const state = {
      name: 'Ada',
      color: '#B44E29',
      cursor: { x: 1.5, y: -20 },
      selection: ['a1', 'b2'],
      editing: null,
      future: { anything: true },
    };
    expect(parsePresenceState(JSON.stringify(state))).toEqual(state);
    expect(parsePresenceState('{}')).toEqual({});
    expect(parsePresenceState('null')).toBeNull();
  });

  it('rejects malformed or mistyped states', () => {
    for (const json of [
      'not json',
      '42',
      '"str"',
      '[]',
      JSON.stringify({ name: '' }),
      JSON.stringify({ name: 'x'.repeat(33) }),
      JSON.stringify({ cursor: { x: 'a', y: 1 } }),
      JSON.stringify({ selection: [1, 2] }),
      JSON.stringify({ editing: 'x'.repeat(65) }),
    ]) {
      expect(parsePresenceState(json), json).toBeUndefined();
    }
  });

  it('counts the name in code points, like display-name validation', () => {
    expect(parsePresenceState(JSON.stringify({ name: '😀'.repeat(32) }))).toBeDefined();
  });

  it(`rejects a state over ${MAX_PRESENCE_STATE_BYTES} bytes`, () => {
    const json = JSON.stringify({ pad: 'x'.repeat(MAX_PRESENCE_STATE_BYTES) });
    expect(parsePresenceState(json)).toBeUndefined();
  });
});
