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

/** An Escape keydown aimed at a button (a control, not the board). */
function escapeOnControl() {
  const button = { isContentEditable: false, matches: () => false, closest: () => null };
  const event = new Event('keydown', { cancelable: true });
  Object.defineProperties(event, { key: { value: 'Escape' }, target: { value: button } });
  return event;
}

describe('attachBoardFocus', () => {
  it('focuses the board on Escape from a control, and hides the ring after a press until blur', () => {
    const board = fakeBoard();
    const target = new EventTarget();
    attachBoardFocus(board, target as Window);

    const escape = escapeOnControl();
    target.dispatchEvent(escape);
    expect(board.focus).toHaveBeenCalledOnce();
    expect(escape.defaultPrevented).toBe(true);

    board.dispatchEvent(new Event('pointerdown'));
    expect(board.attributes.has('data-pointer-focus')).toBe(true);
    board.dispatchEvent(new Event('blur'));
    expect(board.attributes.has('data-pointer-focus')).toBe(false);
  });

  it('removes its listeners and the pointer mark when detached', () => {
    const board = fakeBoard();
    const target = new EventTarget();
    const detach = attachBoardFocus(board, target as Window);
    board.dispatchEvent(new Event('pointerdown'));
    detach();
    expect(board.attributes.has('data-pointer-focus')).toBe(false);

    target.dispatchEvent(escapeOnControl());
    board.dispatchEvent(new Event('pointerdown'));
    expect(board.focus).not.toHaveBeenCalled();
    expect(board.attributes.has('data-pointer-focus')).toBe(false);
  });
});
