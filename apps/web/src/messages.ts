import {
  DISPLAY_NAME_MAX_LENGTH,
  MAX_OBJECTS,
  type BoardDocError,
  type DisplayNameError,
} from '@nook/shared';
import type { BoardsRequestFailure } from '@/api/boards';

/** User-facing copy shared by the landing page and the board. */
export const DISPLAY_NAME_MESSAGES: Record<DisplayNameError, string> = {
  empty: 'Enter your name so others know who you are.',
  'too-long': `Names can be up to ${DISPLAY_NAME_MAX_LENGTH} characters.`,
};

/** Toast copy for a 429; the wait is rounded up to whole minutes past a minute. */
export function rateLimitMessage(retryAfterSeconds: number | null): string {
  if (retryAfterSeconds === null) return 'Too many tries right now. Try again in a minute.';
  if (retryAfterSeconds < 60) {
    const unit = retryAfterSeconds === 1 ? 'second' : 'seconds';
    return `Too many tries right now. Try again in ${retryAfterSeconds} ${unit}.`;
  }
  const minutes = Math.ceil(retryAfterSeconds / 60);
  const unit = minutes === 1 ? 'minute' : 'minutes';
  return `Too many tries right now. Try again in ${minutes} ${unit}.`;
}

export const UNAVAILABLE_MESSAGE = "Couldn't reach nook. Check your connection and try again.";

export const SERVER_ERROR_MESSAGE = 'Something went wrong on our side. Try again.';

/** Toast copy for a boards request that failed for a reason other than the input. */
export function requestFailureMessage(failure: BoardsRequestFailure): string {
  if (failure.kind === 'rate-limited') return rateLimitMessage(failure.retryAfterSeconds);
  if (failure.kind === 'unavailable') return UNAVAILABLE_MESSAGE;
  return SERVER_ERROR_MESSAGE;
}

/** Toast copy when the doc helpers refuse a change (ADR-007 limits). */
export function boardDocErrorMessage(error: BoardDocError): string {
  if (error.reason === 'too-many-objects') {
    return `This board is full: it holds up to ${MAX_OBJECTS.toLocaleString('en-US')} objects.`;
  }
  return 'That change couldn’t be made. Try again.';
}
