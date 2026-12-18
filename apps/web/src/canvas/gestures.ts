import { clampZoom, panBy, wheelZoomFactor, zoomAt, type Camera, type Point } from './camera';

/** A pointer's position relative to the element's top-left corner, in CSS pixels. */
export function localPoint(element: Element, event: { clientX: number; clientY: number }): Point {
  const rect = element.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

/** Pixels per line for wheel events reported in lines (Firefox with a mouse wheel). */
const LINE_HEIGHT = 16;

export interface WheelInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
  metaKey: boolean;
}

/**
 * ctrl/⌘+wheel zooms around the pointer (browsers report a trackpad pinch as
 * ctrl+wheel). A plain wheel or two-finger scroll pans.
 */
export function applyWheel(camera: Camera, input: WheelInput, pointer: Point): Camera {
  const scale = input.deltaMode === 1 ? LINE_HEIGHT : input.deltaMode === 2 ? 100 : 1;
  const dx = input.deltaX * scale;
  const dy = input.deltaY * scale;
  if (input.ctrlKey || input.metaKey) {
    return zoomAt(camera, pointer, camera.zoom * wheelZoomFactor(dy));
  }
  return panBy(camera, -dx, -dy);
}

export interface PanIntent {
  button: number;
  spaceHeld: boolean;
  handTool: boolean;
}

/** Middle mouse always drags the canvas; the primary button does with space or the hand tool. */
export function startsPan({ button, spaceHeld, handTool }: PanIntent): boolean {
  return button === 1 || (button === 0 && (spaceHeld || handTool));
}

function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Two-finger touch: zoom by the change in finger distance around their midpoint, and
 * pan by how far the midpoint moved.
 */
export function applyPinch(
  camera: Camera,
  before: readonly [Point, Point],
  after: readonly [Point, Point],
): Camera {
  const startDistance = distance(...before);
  const ratio = startDistance > 0 ? distance(...after) / startDistance : 1;
  const from = midpoint(...before);
  const to = midpoint(...after);
  const zoomed = zoomAt(camera, from, clampZoom(camera.zoom * ratio));
  return panBy(zoomed, to.x - from.x, to.y - from.y);
}

/** Whether a key event comes from somewhere the user types, where shortcuts must not fire. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as Partial<HTMLElement> | null;
  if (typeof element?.closest !== 'function') return false;
  return element.isContentEditable === true || element.closest('input, textarea, select') !== null;
}

/**
 * Whether a key event is aimed at the board itself, so it may act on the selection:
 * focus is on the board surface (`data-board-surface`) or on nothing (the page body).
 * A focused control (a toolbar button, menu, input or dialog) keeps its own keys, as
 * in the WAI-ARIA toolbar pattern (#78).
 */
export function isBoardKeyTarget(target: EventTarget | null): boolean {
  const element = target as Partial<Element> | null;
  if (typeof element?.matches !== 'function') return true;
  return element.matches('body, [data-board-surface]');
}

/**
 * Whether Escape hands focus back to the board (#78): pressed on a control (not the
 * board, not a field) and not already used there, e.g. to close a menu or popover.
 */
export function escapesToBoard(event: {
  key: string;
  defaultPrevented: boolean;
  target: EventTarget | null;
}): boolean {
  return (
    event.key === 'Escape' &&
    !event.defaultPrevented &&
    !isBoardKeyTarget(event.target) &&
    !isTypingTarget(event.target)
  );
}

/**
 * Whether Backspace's default must be stopped (#78): outside a field it would go back a
 * page in some browsers, leaving the board. Fields keep their Backspace.
 */
export function isBackNavigation(event: {
  key: string;
  defaultPrevented: boolean;
  target: EventTarget | null;
}): boolean {
  return event.key === 'Backspace' && !event.defaultPrevented && !isTypingTarget(event.target);
}

export interface KeyInput {
  key: string;
  code: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/** The Latin letter typed with ⌘/Ctrl, or the physical key's on a non-Latin layout. */
export function commandLetter({ key, code }: KeyInput): string {
  if (/^[a-z]$/i.test(key)) return key.toLowerCase();
  return /^Key([A-Z])$/.exec(code)?.[1]?.toLowerCase() ?? '';
}

export type ZoomShortcut = 'reset' | 'fit';

/** `⌘0` / `Ctrl+0` resets to 100%; `⇧1` fits the content. */
export function zoomShortcut(input: KeyInput): ZoomShortcut | null {
  const command = input.metaKey || input.ctrlKey;
  if (
    command &&
    !input.shiftKey &&
    !input.altKey &&
    (input.key === '0' || input.code === 'Digit0')
  ) {
    return 'reset';
  }
  if (input.shiftKey && !command && !input.altKey && input.code === 'Digit1') return 'fit';
  return null;
}
