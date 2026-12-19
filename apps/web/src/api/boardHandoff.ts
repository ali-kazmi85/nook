import type { BoardInfo } from '@nook/shared';

/**
 * The board the landing page just resolved, handed to the board page so it doesn't look
 * the same board up again (#61). In memory only: a reload or a direct open starts
 * without it and looks the board up. It is used at most once, and a history traversal
 * (back or forward) drops one that no board page took.
 */
let pending: BoardInfo | null = null;

function drop(): void {
  pending = null;
  window.removeEventListener('popstate', drop);
}

/** Hands `board` to the next board page; call it right before navigating there. */
export function handOffBoard(board: BoardInfo): void {
  pending = { slug: board.slug, displayName: board.displayName };
  window.addEventListener('popstate', drop);
}

/**
 * The handed-off board for `slug`, without taking it: safe to call while rendering,
 * which StrictMode repeats.
 */
export function peekHandedOffBoard(slug: string): BoardInfo | null {
  return pending?.slug === slug ? pending : null;
}

/**
 * Run by a board page's lookup effect: takes the handed-off board, whichever board it
 * was for, so no later page uses it. True when the page started with its board
 * (`handedOff`, peeked while rendering) and this is its first lookup, which is then
 * skipped. StrictMode repeats the effect: the repeat skips too, as `handedOff` is the
 * page's own. A retry (`attempt` above 0) always looks the board up.
 */
export function claimHandedOffBoard(
  handedOff: BoardInfo | null,
  slug: string,
  attempt: number,
): boolean {
  drop();
  return attempt === 0 && handedOff?.slug === slug;
}
