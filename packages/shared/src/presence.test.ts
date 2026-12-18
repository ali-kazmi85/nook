import { describe, expect, it } from 'vitest';
import { MAX_STROKE_POINTS } from './doc/limits';
import { MAX_PRESENCE_STATE_BYTES, parsePresenceState } from './presence';

describe('parsePresenceState', () => {
  it('accepts a typical presence state, extra fields, and null (left)', () => {
    const state = {
      participantId: 'V1StGXR8_Z5jdHi6B-myT',
      name: 'Ada',
      color: '#4D7958',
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
      JSON.stringify({ participantId: '' }),
      JSON.stringify({ participantId: 'has spaces' }),
      JSON.stringify({ participantId: 'x'.repeat(65) }),
      JSON.stringify({ color: '#123456' }),
      JSON.stringify({ color: 'url(https://example.com/pixel)' }),
      JSON.stringify({ cursor: { x: 'a', y: 1 } }),
      JSON.stringify({ selection: [1, 2] }),
      JSON.stringify({ editing: 'x'.repeat(65) }),
      JSON.stringify({ drawing: { points: [0, 0, 1], color: 'ink', width: 3 } }),
      JSON.stringify({ drawing: { points: [0, 0], color: '#000', width: 3 } }),
      JSON.stringify({ drawing: { points: [0, 0, 1, 1], pressure: [1], color: 'ink', width: 3 } }),
    ]) {
      expect(parsePresenceState(json), json).toBeUndefined();
    }
  });

  it('accepts a stroke in progress, with or without pen pressure, and null when done', () => {
    const drawing = { points: [0, 0, 10.5, -4], color: 'clay', width: 3 };
    expect(parsePresenceState(JSON.stringify({ drawing }))).toEqual({ drawing });
    const pressed = { ...drawing, pressure: [0.2, 0.9] };
    expect(parsePresenceState(JSON.stringify({ drawing: pressed }))).toEqual({ drawing: pressed });
    expect(parsePresenceState(JSON.stringify({ drawing: null }))).toEqual({ drawing: null });
  });

  it(`fits a full ${MAX_STROKE_POINTS}-point stroke under the byte cap, even unrounded`, () => {
    // Full-precision floats, as raw pointer coordinates and float32 pen pressure come.
    // Clients round to hundredths before publishing (`drawingForPresence`); this is the
    // worst case a client that doesn't could send.
    const points = Array.from(
      { length: MAX_STROKE_POINTS * 2 },
      (_, i) => -12345.678901234567 - i * 0.1234567891,
    );
    const pressure = Array.from({ length: MAX_STROKE_POINTS }, (_, i) =>
      Math.fround(0.123456789 + (i % 7) * 0.1),
    );
    const drawing = { points, pressure, color: 'ink', width: 3 };
    expect(parsePresenceState(JSON.stringify({ drawing }))).toEqual({ drawing });
    const over = { ...drawing, points: [...points, 1, 2], pressure: [...pressure, 0.5] };
    expect(parsePresenceState(JSON.stringify({ drawing: over }))).toBeUndefined();
  });

  it('counts the name in code points, like display-name validation', () => {
    expect(parsePresenceState(JSON.stringify({ name: '😀'.repeat(32) }))).toBeDefined();
  });

  it('accepts a display name only as display-name validation leaves it (#24)', () => {
    const parse = (name: string) => parsePresenceState(JSON.stringify({ name }));
    expect(parse('x'.repeat(32))).toEqual({ name: 'x'.repeat(32) });
    expect(parse('Ada Lovelace 👩\u200D💻')).toBeDefined();
    expect(parse('Ada ❤\uFE0F \u263A\uFE0E')).toBeDefined();
    // Markup is plain text to the schema; the UI renders it as text (see xss.gateway.spec.ts).
    expect(parse('<img src=x onerror=alert(1)>')).toBeDefined();
    for (const name of [
      'x'.repeat(33),
      ' Ada',
      'Ada ',
      'Ada\u0000',
      'A\nda',
      '\u202Eadmin',
      'Ad\u200Ba',
      'Ada\uFEFF',
      '\u2066Ada\u2069',
      // Invisible characters that render as nothing (#24 review).
      '\u3164',
      'Ada\u3164',
      '\u115F\u1160',
      'A\uFFA0da',
      'Ad\u2060a',
      'Ada\u2064',
      'Ada\u206A',
      'Ada\u206F',
      'Ada\u{E0001}',
      'Ada\u{E007F}',
      'A\u00ADda',
      'A\u034Fda',
      'A\u180Eda',
    ]) {
      expect(parse(name), JSON.stringify(name)).toBeUndefined();
    }
  });

  it(`rejects a state over ${MAX_PRESENCE_STATE_BYTES} bytes`, () => {
    const json = JSON.stringify({ pad: 'x'.repeat(MAX_PRESENCE_STATE_BYTES) });
    expect(parsePresenceState(json)).toBeUndefined();
  });
});
