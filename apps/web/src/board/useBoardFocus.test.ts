import { describe, expect, it, vi } from 'vitest';
import { attachBackGuard, attachBoardFocus, focusBoardFromPointer } from './useBoardFocus';

/**
 * A stand-in board element: an event target with focus and attributes. A `focusable`
 * one becomes the active element when focused (an inert one doesn't).
 */
function fakeBoard(doc: { activeElement: Element | null }, focusable = true) {
  const attributes = new Set<string>();
  const board = Object.assign(new EventTarget(), {
    ownerDocument: doc,
    focus: vi.fn(() => {
      if (!focusable || doc.activeElement === (board as unknown)) return;
      doc.activeElement = board as unknown as Element;
      board.dispatchEvent(new Event('focus'));
    }),
    setAttribute: (name: string) => void attributes.add(name),
    removeAttribute: (name: string) => void attributes.delete(name),
    attributes,
  });
  return board;
}

/** A stand-in element: a tag, and whether it sits in a field or a button. */
const element = (tagName: string, inside: 'field' | 'button' | null = null) => ({
  tagName,
  isContentEditable: false,
  matches: () => false,
  closest: (selector: string) =>
    (inside === 'field' && selector.includes('textarea')) ||
    (inside === 'button' && selector === 'button')
      ? {}
      : null,
});

/** A cancelable event of `type` with the given fields (target, key…). */
function event(type: string, fields: Record<string, unknown>) {
  const created = new Event(type, { cancelable: true });
  for (const [name, value] of Object.entries(fields)) {
    Object.defineProperty(created, name, { value });
  }
  return created;
}

function setUp(activeElement: object | null = null) {
  const doc = { activeElement: activeElement as Element | null };
  const board = fakeBoard(doc);
  const shell = new EventTarget();
  const win = new EventTarget();
  const detach = attachBoardFocus({ board, shell, window: win, document: doc });
  /** A press on `target` inside the board. */
  const press = (target: object) => board.dispatchEvent(event('pointerdown', { target }));
  /** Focus reaching the board from a key (Tab). */
  const tabToBoard = () => board.focus();
  const blur = () => {
    doc.activeElement = null;
    board.dispatchEvent(new Event('blur'));
  };
  const marked = () => board.attributes.has('data-pointer-focus');
  return { board, shell, win, doc, detach, press, tabToBoard, blur, marked };
}

describe('attachBoardFocus', () => {
  it('focuses the board on Escape from a control', () => {
    const { board, win } = setUp();
    const escape = event('keydown', { key: 'Escape', target: element('BUTTON') });
    win.dispatchEvent(escape);
    expect(board.focus).toHaveBeenCalledOnce();
    expect(escape.defaultPrevented).toBe(true);
  });

  it('focuses the board on a press on the canvas, unless a field has focus', () => {
    const { board } = setUp();
    board.dispatchEvent(event('pointerdown', { target: element('DIV', 'button') }));
    expect(board.focus).not.toHaveBeenCalled();
    board.dispatchEvent(event('pointerdown', { target: element('CANVAS') }));
    expect(board.focus).toHaveBeenCalledOnce();

    const editing = setUp(element('TEXTAREA', 'field'));
    editing.board.dispatchEvent(event('pointerdown', { target: element('CANVAS') }));
    expect(editing.board.focus).not.toHaveBeenCalled();
  });

  it('keeps focus where it is on a press on a button, not elsewhere', () => {
    const { shell } = setUp();
    const onButton = event('mousedown', { target: element('svg', 'button') });
    shell.dispatchEvent(onButton);
    expect(onButton.defaultPrevented).toBe(true);
    const onLink = event('mousedown', { target: element('A') });
    shell.dispatchEvent(onLink);
    expect(onLink.defaultPrevented).toBe(false);
  });

  it('moves focus from a field to the board on a press on a button, marked as a pointer', () => {
    const { board, shell, press, marked } = setUp(element('TEXTAREA', 'field'));
    // The board sees the press first, while the field still has focus.
    press(element('svg', 'button'));
    expect(marked()).toBe(false);
    shell.dispatchEvent(event('mousedown', { target: element('svg', 'button') }));
    expect(board.focus).toHaveBeenCalledOnce();
    expect(marked()).toBe(true);
    const idle = setUp();
    idle.shell.dispatchEvent(event('mousedown', { target: element('svg', 'button') }));
    expect(idle.board.focus).not.toHaveBeenCalled();
    expect(idle.marked()).toBe(false);
  });

  it('marks the board on a press on a top-bar button while the board has focus', () => {
    const { shell, tabToBoard, marked } = setUp();
    tabToBoard();
    expect(marked()).toBe(false);
    shell.dispatchEvent(event('mousedown', { target: element('svg', 'button') }));
    expect(marked()).toBe(true);
  });

  it('leaves keyboard focus on a control unmarked on a press on another button', () => {
    const { board, shell, marked } = setUp(element('BUTTON', 'button'));
    shell.dispatchEvent(event('mousedown', { target: element('svg', 'button') }));
    expect(board.focus).not.toHaveBeenCalled();
    expect(marked()).toBe(false);
  });

  it('marks focus from a canvas press, and not focus from a key after any presses', () => {
    const { press, tabToBoard, blur, marked } = setUp();
    press(element('CANVAS'));
    expect(marked()).toBe(true);
    blur();
    expect(marked()).toBe(false);
    tabToBoard();
    expect(marked()).toBe(false);
  });

  it('leaves no mark for a press on a control while the board is not focused', () => {
    const { press, tabToBoard, marked } = setUp(element('BUTTON'));
    press(element('svg', 'button'));
    expect(marked()).toBe(false);
    tabToBoard();
    expect(marked()).toBe(false);
  });

  it('marks a press on a control while the board has focus, until a key brings it back', () => {
    const { board, win, press, tabToBoard, blur, marked } = setUp();
    tabToBoard();
    press(element('svg', 'button'));
    expect(marked()).toBe(true);
    blur();
    win.dispatchEvent(event('keydown', { key: 'Escape', target: element('BUTTON') }));
    expect(board.focus).toHaveBeenLastCalledWith();
    expect(marked()).toBe(false);
  });

  it('removes its listeners and the pointer mark when detached', () => {
    const { board, shell, win, detach } = setUp();
    board.dispatchEvent(event('pointerdown', { target: element('DIV') }));
    detach();
    expect(board.attributes.has('data-pointer-focus')).toBe(false);

    win.dispatchEvent(event('keydown', { key: 'Escape', target: element('BUTTON') }));
    board.dispatchEvent(event('pointerdown', { target: element('CANVAS') }));
    const press = event('mousedown', { target: element('svg', 'button') });
    shell.dispatchEvent(press);
    expect(board.focus).not.toHaveBeenCalled();
    expect(board.attributes.has('data-pointer-focus')).toBe(false);
    expect(press.defaultPrevented).toBe(false);
  });
});

describe('focusBoardFromPointer', () => {
  it('focuses the board and marks the focus as from a pointer', () => {
    const doc = { activeElement: null };
    const board = fakeBoard(doc);
    focusBoardFromPointer(board);
    expect(board.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(doc.activeElement).toBe(board);
    expect(board.attributes.has('data-pointer-focus')).toBe(true);
  });

  it('leaves no mark when the board could not take focus', () => {
    const board = fakeBoard({ activeElement: null }, false);
    focusBoardFromPointer(board);
    expect(board.focus).toHaveBeenCalledOnce();
    expect(board.attributes.has('data-pointer-focus')).toBe(false);
  });

  it('does nothing without a board', () => {
    expect(() => focusBoardFromPointer(null)).not.toThrow();
  });
});

describe('attachBackGuard', () => {
  it('stops Backspace outside a field from going back, and leaves fields alone', () => {
    const win = new EventTarget();
    const detach = attachBackGuard(win);
    const onButton = event('keydown', { key: 'Backspace', target: element('BUTTON') });
    win.dispatchEvent(onButton);
    expect(onButton.defaultPrevented).toBe(true);
    const inField = event('keydown', { key: 'Backspace', target: element('INPUT', 'field') });
    win.dispatchEvent(inField);
    expect(inField.defaultPrevented).toBe(false);

    detach();
    const afterDetach = event('keydown', { key: 'Backspace', target: element('BUTTON') });
    win.dispatchEvent(afterDetach);
    expect(afterDetach.defaultPrevented).toBe(false);
  });
});
