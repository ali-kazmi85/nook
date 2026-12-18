import { describe, expect, it, vi } from 'vitest';
import { attachBoardFocus } from './useBoardFocus';

/** A stand-in board element: an event target with focus and attributes. */
function fakeBoard() {
  const attributes = new Set<string>();
  return Object.assign(new EventTarget(), {
    focus: vi.fn(),
    setAttribute: (name: string) => void attributes.add(name),
    removeAttribute: (name: string) => void attributes.delete(name),
    attributes,
  });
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
  const board = fakeBoard();
  const shell = new EventTarget();
  const win = new EventTarget();
  const detach = attachBoardFocus({
    board,
    shell,
    window: win,
    document: { activeElement: activeElement as Element | null },
  });
  return { board, shell, win, detach };
}

describe('attachBoardFocus', () => {
  it('focuses the board on Escape from a control', () => {
    const { board, win } = setUp();
    const escape = event('keydown', { key: 'Escape', target: element('BUTTON') });
    win.dispatchEvent(escape);
    expect(board.focus).toHaveBeenCalledOnce();
    expect(escape.defaultPrevented).toBe(true);
  });

  it('stops Backspace outside a field from going back, and leaves it alone in a field', () => {
    const { win } = setUp();
    const onButton = event('keydown', { key: 'Backspace', target: element('BUTTON') });
    win.dispatchEvent(onButton);
    expect(onButton.defaultPrevented).toBe(true);
    const inField = event('keydown', { key: 'Backspace', target: element('TEXTAREA', 'field') });
    win.dispatchEvent(inField);
    expect(inField.defaultPrevented).toBe(false);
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

  it('moves focus from a field to the board on a press on a button', () => {
    const { board, shell } = setUp(element('TEXTAREA', 'field'));
    shell.dispatchEvent(event('mousedown', { target: element('svg', 'button') }));
    expect(board.focus).toHaveBeenCalledOnce();
    const idle = setUp();
    idle.shell.dispatchEvent(event('mousedown', { target: element('svg', 'button') }));
    expect(idle.board.focus).not.toHaveBeenCalled();
  });

  it('hides the ring after a press on the board until it loses focus', () => {
    const { board } = setUp();
    board.dispatchEvent(event('pointerdown', { target: element('CANVAS') }));
    expect(board.attributes.has('data-pointer-focus')).toBe(true);
    board.dispatchEvent(new Event('blur'));
    expect(board.attributes.has('data-pointer-focus')).toBe(false);
  });

  it('removes its listeners and the pointer mark when detached', () => {
    const { board, shell, win, detach } = setUp();
    board.dispatchEvent(event('pointerdown', { target: element('DIV') }));
    detach();
    expect(board.attributes.has('data-pointer-focus')).toBe(false);

    win.dispatchEvent(event('keydown', { key: 'Escape', target: element('BUTTON') }));
    const backspace = event('keydown', { key: 'Backspace', target: element('BUTTON') });
    win.dispatchEvent(backspace);
    board.dispatchEvent(event('pointerdown', { target: element('CANVAS') }));
    const press = event('mousedown', { target: element('svg', 'button') });
    shell.dispatchEvent(press);
    expect(board.focus).not.toHaveBeenCalled();
    expect(board.attributes.has('data-pointer-focus')).toBe(false);
    expect(backspace.defaultPrevented).toBe(false);
    expect(press.defaultPrevented).toBe(false);
  });
});
