import { useEffect, useLayoutEffect, type RefObject } from 'react';
import { escapesToBoard, isBackNavigation, isTypingTarget } from '@/canvas/gestures';

type Listening = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

/** The board as `focusBoardFromPointer` sees it. */
type FocusableBoard = Pick<HTMLElement, 'focus' | 'setAttribute'> & {
  ownerDocument: Pick<Document, 'activeElement'>;
};

/** Marks focus on the board that came from a pointer: its focus ring stays hidden. */
const POINTER_FOCUS = 'data-pointer-focus';

/**
 * Moves focus to the board because of a pointer press or click (#78), and marks it so
 * the focus ring stays hidden until focus leaves. Browsers would show it when focus
 * comes from an element that showed one (a note's editor, a control or menu item
 * reached by key). Every pointer-driven move to the board goes through here; moves
 * driven by a key (Escape, Tab, the keyboard join) don't, so they show the ring.
 */
export function focusBoardFromPointer(board: FocusableBoard | null | undefined): void {
  if (!board) return;
  board.focus({ preventScroll: true });
  if (Object.is(board.ownerDocument.activeElement, board)) board.setAttribute(POINTER_FOCUS, '');
}

/** What `attachBoardFocus` works with: the board, the page shell around it, the window. */
export interface BoardFocusParts {
  board: Listening & FocusableBoard & Pick<HTMLElement, 'removeAttribute'>;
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
 * - Pointer moves to the board go through `focusBoardFromPointer`.
 * - Escape on a board control hands the keyboard back to the board, unless the control
 *   used it (closing a menu or the sizes popover prevents the default first).
 * - The focus ring (`:focus-visible`) shows when focus reached the board by a key
 *   (Tab, Shift+Tab, Escape). Browsers keep it when the board is then pressed, so a
 *   press while the board has focus (on it, or on a button in the top bar) hides it
 *   until focus leaves (`data-pointer-focus`).
 * Returns a function that removes the listeners.
 */
export function attachBoardFocus({ board, shell, window, document }: BoardFocusParts): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (!escapesToBoard(event)) return;
    event.preventDefault();
    board.focus();
  };
  const onBoardPointerDown = (event: PointerEvent) => {
    // A press on the canvas takes focus to the board, and one on a control over it
    // while the board has focus keeps it there. Presses elsewhere leave no mark, so
    // focus that later arrives by a key still shows the ring.
    const typing = isTypingTarget(document.activeElement);
    const onBoard = Object.is(document.activeElement, board);
    if ((onCanvas(event.target) && !typing) || onBoard) focusBoardFromPointer(board);
  };
  const onBlur = () => board.removeAttribute(POINTER_FOCUS);
  const onMouseDown = (event: MouseEvent) => {
    if (!onButton(event.target)) return;
    event.preventDefault();
    // A field loses focus to a button press as before (ending a note's editing), but
    // to the board, not to the button; the board keeps it.
    const active = document.activeElement;
    if (isTypingTarget(active) || Object.is(active, board)) focusBoardFromPointer(board);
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
    board.removeAttribute(POINTER_FOCUS);
  };
}

/**
 * `attachBoardFocus` on the board, its shell, the window and the document while
 * `enabled`, from the commit that enables it (a layout effect; issue 261).
 */
export function useBoardFocus(
  board: RefObject<HTMLElement | null>,
  shell: RefObject<HTMLElement | null>,
  enabled: boolean,
): void {
  useLayoutEffect(() => {
    if (!enabled || !board.current || !shell.current) return;
    return attachBoardFocus({ board: board.current, shell: shell.current, window, document });
  }, [board, shell, enabled]);
}

/**
 * Stops Backspace outside a field from going back a page (#78), for the whole life of
 * the board page: before joining (the join card), after, and read-only or offline.
 * Fields keep their Backspace. Returns a function that removes the listener.
 */
export function attachBackGuard(target: Listening): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (isBackNavigation(event)) event.preventDefault();
  };
  target.addEventListener('keydown', onKeyDown as EventListener);
  return () => target.removeEventListener('keydown', onKeyDown as EventListener);
}

/** `attachBackGuard` on the window while the board page is mounted. */
export function useBackGuard(): void {
  useEffect(() => attachBackGuard(window), []);
}
