import {
  BOARD_NAME_INPUT_MAX_LENGTH,
  BOARD_NAME_MAX_LENGTH,
  normalizeBoardName,
  validateDisplayName,
  type BoardNameError,
} from '@nook/shared';
import { DISPLAY_NAME_MESSAGES } from '@/messages';

const BOARD_NAME_MESSAGES: Record<BoardNameError, string> = {
  empty: 'Enter a board name.',
  'too-long': `Board names can be up to ${BOARD_NAME_MAX_LENGTH} characters.`,
  'no-letters-or-numbers': 'Board names need at least one letter or number.',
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
