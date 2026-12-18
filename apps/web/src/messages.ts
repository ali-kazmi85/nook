import {
  DISPLAY_NAME_MAX_LENGTH,
  MAX_OBJECTS,
  MAX_STROKE_POINTS,
  MAX_TEXT_LENGTH,
  SyncCloseCode,
  type BoardDocError,
  type DisplayNameError,
  type DocUpdateError,
} from '@nook/shared';
import type { BoardsRequestFailure } from '@/api/boards';
import type { SyncRejection } from '@/sync/syncProvider';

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

/** Toast copy when the board's IndexedDB cache couldn't open or had to detach (#68). */
export const OFFLINE_CACHE_UNAVAILABLE_MESSAGE =
  'Offline copy unavailable. Your changes still sync, but changes made while offline won’t survive a reload.';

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

const count = (n: number) => n.toLocaleString('en-US');
const NOT_SAVED = 'Your latest change wasn’t saved.';

/** What the board tells the participant when the gateway refuses their changes. */
export interface SyncRejectionNotice {
  message: string;
  /** The board has reached its size limit: it becomes read-only (ADR-007). */
  readOnly: boolean;
}

const UPDATE_REJECTED: Partial<Record<DocUpdateError, string>> = {
  'too-many-objects': `This board is full: it holds up to ${count(MAX_OBJECTS)} objects. ${NOT_SAVED}`,
  'text-too-long': `Text can be up to ${count(MAX_TEXT_LENGTH)} characters. ${NOT_SAVED}`,
  'too-many-points': `Strokes can have up to ${count(MAX_STROKE_POINTS)} points. ${NOT_SAVED}`,
};

/** Toast copy for a close in which the gateway refused this client's frames (ADR-007). */
export function syncRejectionNotice({ code, reason }: SyncRejection): SyncRejectionNotice {
  if (code === SyncCloseCode.updateRejected && reason === 'board-too-large') {
    return {
      message: 'This board has reached its size limit, so it’s read-only now.',
      readOnly: true,
    };
  }
  if (code === SyncCloseCode.rateLimited) {
    return { message: 'Too many changes at once. Reconnecting…', readOnly: false };
  }
  if (code === SyncCloseCode.tooLarge) {
    return { message: `That change is too big to send. ${NOT_SAVED}`, readOnly: false };
  }
  const known = UPDATE_REJECTED[reason as DocUpdateError];
  return { message: known ?? `That change couldn’t be saved. ${NOT_SAVED}`, readOnly: false };
}
