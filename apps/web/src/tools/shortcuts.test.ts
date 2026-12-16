import { describe, expect, it } from 'vitest';
import type { KeyInput } from '@/canvas/gestures';
import { toolShortcut, type ShortcutContext } from './shortcuts';

const key = (k: string, input: Partial<KeyInput> = {}): KeyInput => ({
  key: k,
  code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : '',
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...input,
});

const canvas = { closest: () => null, isContentEditable: false } as unknown as EventTarget;
const field = { closest: () => ({}), isContentEditable: false } as unknown as EventTarget;
const editable = { closest: () => null, isContentEditable: true } as unknown as EventTarget;
const onCanvas: ShortcutContext = { target: canvas, editing: false };

describe('toolShortcut', () => {
  it.each([
    ['v', 'select'],
    ['h', 'hand'],
    ['p', 'pen'],
    ['e', 'eraser'],
    ['t', 'text'],
    ['s', 'sticky'],
    ['r', 'rectangle'],
    ['a', 'arrow'],
  ] as const)('maps %s to the %s tool', (letter, tool) => {
    expect(toolShortcut(key(letter), onCanvas)).toBe(tool);
  });

  it('accepts caps lock (an upper-case key without shift)', () => {
    expect(toolShortcut(key('V'), onCanvas)).toBe('select');
  });

  it('falls back to the physical key on non-Latin layouts', () => {
    expect(toolShortcut(key('м', { code: 'KeyV' }), onCanvas)).toBe('select');
  });

  it('does not fall back for punctuation on remapped Latin layouts (Dvorak, Colemak)', () => {
    expect(toolShortcut(key('.', { code: 'KeyE' }), onCanvas)).toBeNull();
    expect(toolShortcut(key(';', { code: 'KeyP' }), onCanvas)).toBeNull();
  });

  it('ignores keys that are not tool shortcuts', () => {
    expect(toolShortcut(key('x'), onCanvas)).toBeNull();
    expect(toolShortcut(key('1', { code: 'Digit1' }), onCanvas)).toBeNull();
    expect(toolShortcut(key('Escape', { code: 'Escape' }), onCanvas)).toBeNull();
  });

  it.each(['metaKey', 'ctrlKey', 'altKey', 'shiftKey'] as const)(
    'leaves %s combinations to the browser and other shortcuts',
    (modifier) => {
      expect(toolShortcut(key('v', { [modifier]: true }), onCanvas)).toBeNull();
      expect(toolShortcut(key('r', { [modifier]: true }), onCanvas)).toBeNull();
    },
  );

  it('is suppressed while typing in an input, textarea or editable content', () => {
    expect(toolShortcut(key('v'), { target: field, editing: false })).toBeNull();
    expect(toolShortcut(key('t'), { target: editable, editing: false })).toBeNull();
  });

  it('is suppressed while editing on the canvas', () => {
    expect(toolShortcut(key('p'), { target: canvas, editing: true })).toBeNull();
  });

  it('works when the event has no element target', () => {
    expect(toolShortcut(key('h'), { target: null, editing: false })).toBe('hand');
  });
});
