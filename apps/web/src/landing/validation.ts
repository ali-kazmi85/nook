import {
  BOARD_NAME_INPUT_MAX_LENGTH,
  BOARD_NAME_MAX_LENGTH,
  DISPLAY_NAME_MAX_LENGTH,
  normalizeBoardName,
  validateDisplayName,
  type BoardNameError,
  type DisplayNameError,
} from '@nook/shared';
import type { BoardsRequestFailure } from '@/api/boards';

const BOARD_NAME_MESSAGES: Record<BoardNameError, string> = {
  empty: 'Enter a board name.',
  'too-long': `Board names can be up to ${BOARD_NAME_MAX_LENGTH} characters.`,
  'no-letters-or-numbers': 'Board names need at least one letter or number.',
};

export const DISPLAY_NAME_MESSAGES: Record<DisplayNameError, string> = {
  empty: 'Enter your name so others know who you are.',
  'too-long': `Names can be up to ${DISPLAY_NAME_MAX_LENGTH} characters.`,
};

export interface JoinFormErrors {
  boardName?: string;
  displayName?: string;
}

export type JoinFormValidation =
  | { ok: true; boardName: string; slug: string; displayName: string }
  | { ok: false; errors: JoinFormErrors };

/**
 * Client-side check of the landing form, using the same rules as the server (ADR-006,
 * ADR-007). The server stays authoritative; this only gives instant feedback.
 */
export function validateJoinForm(boardName: string, displayName: string): JoinFormValidation {
  // The API rejects raw names over this before normalizing (invalid_request), so mirror it.
  const board =
    boardName.length > BOARD_NAME_INPUT_MAX_LENGTH
      ? ({ ok: false, reason: 'too-long' } as const)
      : normalizeBoardName(boardName);
  const name = validateDisplayName(displayName);
  if (board.ok && name.ok) {
    return { ok: true, boardName, slug: board.slug, displayName: name.name };
  }
  const errors: JoinFormErrors = {};
  if (!board.ok) errors.boardName = BOARD_NAME_MESSAGES[board.reason];
  if (!name.ok) errors.displayName = DISPLAY_NAME_MESSAGES[name.reason];
  return { ok: false, errors };
}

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
