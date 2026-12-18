import { useEffect, type RefObject } from 'react';
import { escapesToBoard, isBackNavigation, isTypingTarget } from '@/canvas/gestures';

type Listening = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

/** What `attachBoardFocus` works with: the board, the page shell around it, the window. */
export interface BoardFocusParts {
  board: Listening & Pick<HTMLElement, 'focus' | 'setAttribute' | 'removeAttribute'>;
  /** The top bar and the board: presses on their buttons keep focus where it is. */
  shell: Listening;
  window: Listening;
  document: Pick<Document, 'activeElement'>;
}

/** Whether a press lands on the canvas stage itself, not on a control over it. */
const onCanvas = (target: EventTarget | null) =>
  (target as Partial<Element> | null)?.tagName === 'CANVAS';

/** Whether a press lands on a button, which then acts without taking focus. */
const onButton = (target: EventTarget | null) => {
  const element = target as Partial<Element> | null;
  return typeof element?.closest === 'function' && element.closest('button') !== null;
};

/**
 * Keyboard focus for the board (#78), which is a tab stop and the only place its
 * selection shortcuts act:
 * - A press on the canvas (select, marquee, pan, draw) focuses the board, even when a
 *   pan stops the browser from doing so, unless a field (a note's editor) has focus.
 * - A press on a button in the top bar or over the board (rail, zoom, selection
 *   toolbar) runs it without taking focus, so a mouse user's keys stay on the board;
 *   from a field (a note's editor), focus goes to the board. Keyboard focus on those
 *   buttons (Tab, arrows) is unchanged.
 * - Escape on a board control hands the keyboard back to the board, unless the control
 *   used it (closing a menu or the sizes popover prevents the default first).
 * - Backspace outside a field never goes back a page.
 * - A press on the board hides the keyboard focus ring until focus leaves it
 *   (`data-pointer-focus`): browsers keep `:focus-visible` on an element that was
 *   already focused from the keyboard when it is then clicked.
 * Returns a function that removes the listeners.
 */
export function attachBoardFocus({ board, shell, window, document }: BoardFocusParts): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (escapesToBoard(event)) {
      event.preventDefault();
      board.focus();
    } else if (isBackNavigation(event)) {
      event.preventDefault();
    }
  };
  const onBoardPointerDown = (event: PointerEvent) => {
    board.setAttribute('data-pointer-focus', '');
    if (onCanvas(event.target) && !isTypingTarget(document.activeElement)) {
      board.focus({ preventScroll: true });
    }
  };
  const onBlur = () => board.removeAttribute('data-pointer-focus');
  const onMouseDown = (event: MouseEvent) => {
    if (!onButton(event.target)) return;
    event.preventDefault();
    // A field loses focus to a button press as before (ending a note's editing), but
    // to the board, not to the button.
    if (isTypingTarget(document.activeElement)) board.focus({ preventScroll: true });
  };
  const listeners: [Listening, string, EventListener][] = [
    [window, 'keydown', onKeyDown as EventListener],
    [board, 'pointerdown', onBoardPointerDown as EventListener],
    [board, 'blur', onBlur],
    [shell, 'mousedown', onMouseDown as EventListener],
  ];
  for (const [target, type, listener] of listeners) target.addEventListener(type, listener);
  return () => {
    for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
    board.removeAttribute('data-pointer-focus');
  };
}

/** `attachBoardFocus` on the board, its shell, the window and the document while `enabled`. */
export function useBoardFocus(
  board: RefObject<HTMLElement | null>,
  shell: RefObject<HTMLElement | null>,
  enabled: boolean,
): void {
  useEffect(() => {
    if (!enabled || !board.current || !shell.current) return;
    return attachBoardFocus({ board: board.current, shell: shell.current, window, document });
  }, [board, shell, enabled]);
}
