import { describe, expect, it } from 'vitest';
import { screenToWorld, type Camera } from './camera';
import {
  applyPinch,
  applyWheel,
  escapesToBoard,
  isBackNavigation,
  isBoardKeyTarget,
  isTypingTarget,
  startsPan,
  zoomShortcut,
  type KeyInput,
  type WheelInput,
} from './gestures';

const camera: Camera = { x: 10, y: 20, zoom: 1 };
const wheel = (input: Partial<WheelInput>): WheelInput => ({
  deltaX: 0,
  deltaY: 0,
  deltaMode: 0,
  ctrlKey: false,
  metaKey: false,
  ...input,
});
const pointer = { x: 400, y: 300 };

describe('applyWheel', () => {
  it('pans with a plain wheel or two-finger scroll', () => {
    expect(applyWheel(camera, wheel({ deltaX: 5, deltaY: -30 }), pointer)).toEqual({
      x: 5,
      y: 50,
      zoom: 1,
    });
  });

  it('scales line-mode deltas to pixels', () => {
    expect(applyWheel(camera, wheel({ deltaY: 3, deltaMode: 1 }), pointer).y).toBe(20 - 48);
  });

  it.each(['ctrlKey', 'metaKey'] as const)('zooms around the pointer with %s', (key) => {
    const zoomedIn = applyWheel(camera, wheel({ deltaY: -20, [key]: true }), pointer);
    expect(zoomedIn.zoom).toBeGreaterThan(1);
    const before = screenToWorld(camera, pointer);
    const after = screenToWorld(zoomedIn, pointer);
    expect(after.x).toBeCloseTo(before.x, 9);
    expect(after.y).toBeCloseTo(before.y, 9);
    expect(applyWheel(camera, wheel({ deltaY: 20, ctrlKey: true }), pointer).zoom).toBeLessThan(1);
  });
});

describe('startsPan', () => {
  it('pans with the middle button', () => {
    expect(startsPan({ button: 1, spaceHeld: false, handTool: false })).toBe(true);
  });

  it('pans with the primary button only while space is held or with the hand tool', () => {
    expect(startsPan({ button: 0, spaceHeld: false, handTool: false })).toBe(false);
    expect(startsPan({ button: 0, spaceHeld: true, handTool: false })).toBe(true);
    expect(startsPan({ button: 0, spaceHeld: false, handTool: true })).toBe(true);
  });

  it('never pans with the secondary button', () => {
    expect(startsPan({ button: 2, spaceHeld: true, handTool: true })).toBe(false);
  });
});

describe('applyPinch', () => {
  it('zooms by the finger distance ratio around the midpoint', () => {
    const next = applyPinch(
      camera,
      [
        { x: 100, y: 100 },
        { x: 200, y: 100 },
      ],
      [
        { x: 50, y: 100 },
        { x: 250, y: 100 },
      ],
    );
    expect(next.zoom).toBeCloseTo(2, 9);
    const mid = { x: 150, y: 100 };
    expect(screenToWorld(next, mid).x).toBeCloseTo(screenToWorld(camera, mid).x, 9);
  });

  it('pans by the midpoint movement', () => {
    const next = applyPinch(
      camera,
      [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ],
      [
        { x: 30, y: 40 },
        { x: 130, y: 40 },
      ],
    );
    expect(next).toEqual({ x: 40, y: 60, zoom: 1 });
  });
});

describe('zoomShortcut', () => {
  const key = (input: Partial<KeyInput>): KeyInput => ({
    key: '',
    code: '',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...input,
  });

  it('maps ⌘0 and Ctrl+0 to reset', () => {
    expect(zoomShortcut(key({ key: '0', code: 'Digit0', metaKey: true }))).toBe('reset');
    expect(zoomShortcut(key({ key: '0', code: 'Digit0', ctrlKey: true }))).toBe('reset');
  });

  it('maps ⇧1 to fit, whatever character the layout produces', () => {
    expect(zoomShortcut(key({ key: '!', code: 'Digit1', shiftKey: true }))).toBe('fit');
  });

  it('ignores everything else', () => {
    expect(zoomShortcut(key({ key: '0', code: 'Digit0' }))).toBeNull();
    expect(zoomShortcut(key({ key: '1', code: 'Digit1' }))).toBeNull();
    expect(
      zoomShortcut(key({ key: '!', code: 'Digit1', shiftKey: true, metaKey: true })),
    ).toBeNull();
    expect(zoomShortcut(key({ key: '0', code: 'Digit0', metaKey: true, altKey: true }))).toBeNull();
  });
});

describe('isTypingTarget', () => {
  const element = (matches: boolean, isContentEditable = false) =>
    ({ isContentEditable, closest: () => (matches ? {} : null) }) as unknown as EventTarget;

  it('is true inside inputs and editable content', () => {
    expect(isTypingTarget(element(true))).toBe(true);
    expect(isTypingTarget(element(false, true))).toBe(true);
  });

  it('is false elsewhere', () => {
    expect(isTypingTarget(element(false))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

describe('isBoardKeyTarget', () => {
  /** A stand-in element answering `matches` for tag and attribute selectors. */
  const element = (tag: string, attributes: string[] = []) =>
    ({
      matches: (selectors: string) =>
        selectors
          .split(',')
          .map((selector) => selector.trim())
          .some((selector) => selector === tag || attributes.some((a) => selector === `[${a}]`)),
    }) as unknown as EventTarget;

  it('is true on the board surface, the page body and with nothing focused', () => {
    expect(isBoardKeyTarget(element('main', ['data-board-surface']))).toBe(true);
    expect(isBoardKeyTarget(element('body'))).toBe(true);
    expect(isBoardKeyTarget(null)).toBe(true);
    expect(isBoardKeyTarget({} as EventTarget)).toBe(true);
  });

  it('is false on controls, fields and editable content', () => {
    expect(isBoardKeyTarget(element('button'))).toBe(false);
    expect(isBoardKeyTarget(element('input'))).toBe(false);
    expect(isBoardKeyTarget(element('textarea'))).toBe(false);
    expect(isBoardKeyTarget(element('div', ['contenteditable']))).toBe(false);
    expect(isBoardKeyTarget(element('div', ['role']))).toBe(false);
  });
});

describe('escapesToBoard', () => {
  /** A stand-in element: `tag` for `matches`, and whether it sits in a field for `closest`. */
  const element = (tag: string, field = false) =>
    ({
      isContentEditable: false,
      matches: (selectors: string) => selectors.split(', ').includes(tag),
      closest: () => (field ? {} : null),
    }) as unknown as EventTarget;
  const escape = (target: EventTarget | null, defaultPrevented = false) => ({
    key: 'Escape',
    defaultPrevented,
    target,
  });

  it('is true for Escape on a control', () => {
    expect(escapesToBoard(escape(element('button')))).toBe(true);
  });

  it('is false when the control already used Escape, or for other keys', () => {
    expect(escapesToBoard(escape(element('button'), true))).toBe(false);
    expect(escapesToBoard({ ...escape(element('button')), key: 'Enter' })).toBe(false);
  });

  it('is false on the board, the body and in fields', () => {
    expect(escapesToBoard(escape(element('[data-board-surface]')))).toBe(false);
    expect(escapesToBoard(escape(element('body')))).toBe(false);
    expect(escapesToBoard(escape(null))).toBe(false);
    expect(escapesToBoard(escape(element('textarea', true)))).toBe(false);
  });
});

describe('isBackNavigation', () => {
  const target = (field: boolean) =>
    ({ isContentEditable: false, closest: () => (field ? {} : null) }) as unknown as EventTarget;
  const backspace = (field: boolean, defaultPrevented = false) => ({
    key: 'Backspace',
    defaultPrevented,
    target: target(field),
  });

  it('is true for Backspace outside a field', () => {
    expect(isBackNavigation(backspace(false))).toBe(true);
    expect(isBackNavigation({ ...backspace(false), target: null })).toBe(true);
  });

  it('is false in a field, once handled, and for other keys', () => {
    expect(isBackNavigation(backspace(true))).toBe(false);
    expect(isBackNavigation(backspace(false, true))).toBe(false);
    expect(isBackNavigation({ ...backspace(false), key: 'Delete' })).toBe(false);
  });
});
