import { BoardDocError, SyncCloseCode } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import {
  boardDocErrorMessage,
  rateLimitMessage,
  requestFailureMessage,
  SERVER_ERROR_MESSAGE,
  syncRejectionNotice,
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

describe('boardDocErrorMessage', () => {
  it('names the object limit when the board is full', () => {
    expect(boardDocErrorMessage(new BoardDocError('too-many-objects'))).toBe(
      'This board is full: it holds up to 5,000 objects.',
    );
  });

  it('has a generic message for a refused change', () => {
    expect(boardDocErrorMessage(new BoardDocError('invalid-object'))).toMatch(/Try again/);
  });
});

describe('syncRejectionNotice (#24)', () => {
  const rejected = (reason: string) =>
    syncRejectionNotice({ code: SyncCloseCode.updateRejected, reason });

  it('names the limit a refused change hit', () => {
    expect(rejected('too-many-objects').message).toMatch(/holds up to 5,000 objects/);
    expect(rejected('text-too-long').message).toMatch(/up to 10,000 characters/);
    expect(rejected('too-many-points').message).toMatch(/up to 2,000 points/);
    for (const reason of ['too-many-objects', 'text-too-long', 'too-many-points', 'malformed']) {
      expect(rejected(reason)).toMatchObject({ readOnly: false, message: /wasn’t saved/ });
    }
  });

  it('makes the board read-only once it reaches its size limit', () => {
    expect(rejected('board-too-large')).toEqual({
      message: 'This board has reached its size limit, so it’s read-only now.',
      readOnly: true,
    });
  });

  it('explains a frame over 1 MB and a connection over its message budget', () => {
    expect(syncRejectionNotice({ code: SyncCloseCode.tooLarge, reason: '' })).toEqual({
      message: 'That change is too big to send. Your latest change wasn’t saved.',
      readOnly: false,
    });
    expect(
      syncRejectionNotice({ code: SyncCloseCode.rateLimited, reason: 'rate limited' }),
    ).toEqual({ message: 'Too many changes at once. Reconnecting…', readOnly: false });
  });
});
