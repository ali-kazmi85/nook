import { describe, expect, it } from 'vitest';
import {
  rateLimitMessage,
  requestFailureMessage,
  SERVER_ERROR_MESSAGE,
  UNAVAILABLE_MESSAGE,
  validateJoinForm,
} from './validation';

describe('validateJoinForm', () => {
  it('accepts a valid form and returns the slug and cleaned name', () => {
    expect(validateJoinForm('  Design Sync ', ' Ali ')).toEqual({
      ok: true,
      boardName: '  Design Sync ',
      slug: 'design-sync',
      displayName: 'Ali',
    });
  });

  it('reports both fields when both are empty', () => {
    expect(validateJoinForm('   ', '')).toEqual({
      ok: false,
      errors: {
        boardName: 'Enter a board name.',
        displayName: 'Enter your name so others know who you are.',
      },
    });
  });

  it('rejects board names without letters or numbers', () => {
    expect(validateJoinForm('!!!', 'Ali')).toEqual({
      ok: false,
      errors: { boardName: 'Board names need at least one letter or number.' },
    });
  });

  it('rejects names over the length limits', () => {
    expect(validateJoinForm('a'.repeat(61), 'b'.repeat(33))).toEqual({
      ok: false,
      errors: {
        boardName: 'Board names can be up to 60 characters.',
        displayName: 'Names can be up to 32 characters.',
      },
    });
  });
});

describe('validateJoinForm raw length', () => {
  it('rejects raw names the API would refuse even if they normalize short enough', () => {
    const padded = `${'a'.repeat(10)}${' '.repeat(240)}`;
    expect(validateJoinForm(padded, 'Ali')).toEqual({
      ok: false,
      errors: { boardName: 'Board names can be up to 60 characters.' },
    });
    expect(validateJoinForm(`${'a'.repeat(10)}${' '.repeat(230)}`, 'Ali').ok).toBe(true);
  });
});

describe('rateLimitMessage', () => {
  it.each([
    [null, 'Too many tries right now. Try again in a minute.'],
    [1, 'Too many tries right now. Try again in 1 second.'],
    [30, 'Too many tries right now. Try again in 30 seconds.'],
    [60, 'Too many tries right now. Try again in 1 minute.'],
    [61, 'Too many tries right now. Try again in 2 minutes.'],
  ])('retry after %s', (seconds, message) => {
    expect(rateLimitMessage(seconds)).toBe(message);
  });
});

describe('requestFailureMessage', () => {
  it('maps each failure to its toast copy', () => {
    expect(requestFailureMessage({ ok: false, kind: 'rate-limited', retryAfterSeconds: 5 })).toBe(
      rateLimitMessage(5),
    );
    expect(requestFailureMessage({ ok: false, kind: 'unavailable' })).toBe(UNAVAILABLE_MESSAGE);
    expect(requestFailureMessage({ ok: false, kind: 'server-error' })).toBe(SERVER_ERROR_MESSAGE);
  });
});
