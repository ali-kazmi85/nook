import { describe, expect, it } from 'vitest';
import {
  rateLimitMessage,
  requestFailureMessage,
  SERVER_ERROR_MESSAGE,
  UNAVAILABLE_MESSAGE,
} from './messages';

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
