import { nanoid } from 'nanoid';

/**
 * A temporary id for this browser tab's participant (PRD 3.4). It lives in
 * sessionStorage only, so it survives reloads of the tab but never leaves the
 * browser as a stored identity; display names don't need to be unique because of it.
 */
export const PARTICIPANT_ID_KEY = 'nook:participant-id';

const ID_PATTERN = /^[\w-]{21}$/;

function browserSession(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

/** This tab's participant id, created on first use. Without storage, a fresh id each call. */
export function participantId(session: Storage | undefined = browserSession()): string {
  try {
    const stored = session?.getItem(PARTICIPANT_ID_KEY);
    if (stored && ID_PATTERN.test(stored)) return stored;
  } catch {
    // Privacy mode: fall through to a fresh id.
  }
  const id = nanoid();
  try {
    session?.setItem(PARTICIPANT_ID_KEY, id);
  } catch {
    // Quota or privacy mode: the id just lasts as long as its caller keeps it.
  }
  return id;
}
