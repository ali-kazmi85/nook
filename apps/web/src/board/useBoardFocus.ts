import { useEffect, type RefObject } from 'react';
import { escapesToBoard } from '@/canvas/gestures';

/** The parts of the board element that `attachBoardFocus` uses. */
export type BoardFocusElement = Pick<
  HTMLElement,
  'addEventListener' | 'removeEventListener' | 'focus' | 'setAttribute' | 'removeAttribute'
>;

/**
 * Keyboard focus for the board (#78), which is a tab stop:
 * - Escape on a board control (tool rail, zoom, top bar, selection toolbar) hands the
 *   keyboard back to the board, so its selection shortcuts work again. A control that
 *   uses Escape itself (closing a menu or the sizes popover) prevents the default first.
 * - A click or tap on the board hides the keyboard focus ring until focus leaves it
 *   (`data-pointer-focus`): browsers keep `:focus-visible` on an element that was
 *   already focused from the keyboard when it is then clicked.
 * Returns a function that removes the listeners.
 */
export function attachBoardFocus(
  element: BoardFocusElement,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>,
): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (!escapesToBoard(event)) return;
    event.preventDefault();
    element.focus();
  };
  const onPointerDown = () => element.setAttribute('data-pointer-focus', '');
  const onBlur = () => element.removeAttribute('data-pointer-focus');
  target.addEventListener('keydown', onKeyDown);
  element.addEventListener('pointerdown', onPointerDown);
  element.addEventListener('blur', onBlur);
  return () => {
    target.removeEventListener('keydown', onKeyDown);
    element.removeEventListener('pointerdown', onPointerDown);
    element.removeEventListener('blur', onBlur);
    element.removeAttribute('data-pointer-focus');
  };
}

/** `attachBoardFocus` on the board element and the window while `enabled`. */
export function useBoardFocus(board: RefObject<HTMLElement | null>, enabled: boolean): void {
  useEffect(() => {
    const element = board.current;
    if (!enabled || !element) return;
    return attachBoardFocus(element, window);
  }, [board, enabled]);
}
