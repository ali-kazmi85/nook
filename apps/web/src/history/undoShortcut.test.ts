import { describe, expect, it } from 'vitest';
import type { KeyInput } from '@/canvas/gestures';
import { undoShortcut } from './undoShortcut';

const key = (input: Partial<KeyInput> & Pick<KeyInput, 'key'>): KeyInput => ({
  code: '',
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...input,
});

describe('undoShortcut', () => {
  it('undoes on ⌘Z and Ctrl+Z', () => {
    expect(undoShortcut(key({ key: 'z', code: 'KeyZ', metaKey: true }))).toBe('undo');
    expect(undoShortcut(key({ key: 'z', code: 'KeyZ', ctrlKey: true }))).toBe('undo');
  });

  it('redoes on ⇧⌘Z, Ctrl+Shift+Z, ⌘Y and Ctrl+Y', () => {
    expect(undoShortcut(key({ key: 'Z', code: 'KeyZ', metaKey: true, shiftKey: true }))).toBe(
      'redo',
    );
    expect(undoShortcut(key({ key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true }))).toBe(
      'redo',
    );
    expect(undoShortcut(key({ key: 'y', code: 'KeyY', metaKey: true }))).toBe('redo');
    expect(undoShortcut(key({ key: 'y', code: 'KeyY', ctrlKey: true }))).toBe('redo');
  });

  it('follows the physical key on a non-Latin layout', () => {
    expect(undoShortcut(key({ key: 'я', code: 'KeyZ', metaKey: true }))).toBe('undo');
  });

  it('ignores other keys and modifier combinations', () => {
    expect(undoShortcut(key({ key: 'z', code: 'KeyZ' }))).toBeNull();
    expect(undoShortcut(key({ key: 'z', code: 'KeyZ', metaKey: true, altKey: true }))).toBeNull();
    expect(undoShortcut(key({ key: 'Y', code: 'KeyY', metaKey: true, shiftKey: true }))).toBeNull();
    expect(undoShortcut(key({ key: 'x', code: 'KeyX', metaKey: true }))).toBeNull();
  });
});
