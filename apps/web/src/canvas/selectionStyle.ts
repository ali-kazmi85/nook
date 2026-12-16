import {
  INK_COLORS,
  noteColors,
  updateObjects,
  type BoardObject,
  type InkColor,
  type NoteColor,
} from '@nook/shared';
import type * as Y from 'yjs';

/** The "Aa" font sizes for notes and text, in canvas units. New notes start at M. */
export const FONT_SIZES = { s: 14, m: 16, l: 24 } as const;
export type FontSizeStep = keyof typeof FONT_SIZES;
export const FONT_SIZE_STEPS = Object.keys(FONT_SIZES) as FontSizeStep[];

export type Palette =
  { kind: 'note'; colors: readonly NoteColor[] } | { kind: 'ink'; colors: readonly InkColor[] };

const NOTE_PALETTE: Palette = { kind: 'note', colors: Object.keys(noteColors) as NoteColor[] };
const INK_PALETTE: Palette = { kind: 'ink', colors: INK_COLORS };

/**
 * The swatches that suit every selected object: sticky colors for notes, ink colors
 * for text, shapes, lines and strokes. Null for an empty or mixed selection, whose
 * objects share no palette.
 */
export function paletteFor(objects: readonly BoardObject[]): Palette | null {
  if (objects.length === 0) return null;
  if (objects.every((object) => object.type === 'sticky')) return NOTE_PALETTE;
  if (objects.every((object) => object.type !== 'sticky')) return INK_PALETTE;
  return null;
}

function shared<T>(values: readonly T[]): T | null {
  const [first] = values;
  return first !== undefined && values.every((value) => value === first) ? first : null;
}

/** The color every selected object has, or null if they differ. */
export function sharedColor(objects: readonly BoardObject[]): string | null {
  return shared(objects.map((object) => object.color));
}

/** Whether every selected object has a font size (notes and text). */
export function hasFontSize(objects: readonly BoardObject[]): boolean {
  return objects.length > 0 && objects.every((object) => 'fontSize' in object);
}

/** The size step every selected object is at, or null if they differ or sit off the steps. */
export function sharedFontSizeStep(objects: readonly BoardObject[]): FontSizeStep | null {
  const size = shared(objects.map((object) => ('fontSize' in object ? object.fontSize : null)));
  return FONT_SIZE_STEPS.find((step) => FONT_SIZES[step] === size) ?? null;
}

/** Sets the color of every listed object in one transaction. Throws like `updateObjects`. */
export function setColor(doc: Y.Doc, ids: readonly string[], color: NoteColor | InkColor): void {
  updateObjects(
    doc,
    ids.map((id) => ({ id, patch: { color } })),
  );
}

/** Sets the font size of every listed object in one transaction. Throws like `updateObjects`. */
export function setFontSize(doc: Y.Doc, ids: readonly string[], step: FontSizeStep): void {
  const fontSize = FONT_SIZES[step];
  updateObjects(
    doc,
    ids.map((id) => ({ id, patch: { fontSize } })),
  );
}

/** A toggle's state over a selection: on for all, off for all, or mixed. */
export type ToggleState = boolean | 'mixed';

function toggleState(values: readonly boolean[]): ToggleState {
  if (values.every(Boolean)) return true;
  return values.some(Boolean) ? 'mixed' : false;
}

/** Whether every selected object can be dashed (shapes, lines and arrows). */
export function canDash(objects: readonly BoardObject[]): boolean {
  return objects.length > 0 && objects.every((object) => 'dashed' in object);
}

export function dashedState(objects: readonly BoardObject[]): ToggleState {
  return toggleState(objects.map((object) => 'dashed' in object && object.dashed));
}

/** Sets `dashed` on every listed object in one transaction. Throws like `updateObjects`. */
export function setDashed(doc: Y.Doc, ids: readonly string[], dashed: boolean): void {
  updateObjects(
    doc,
    ids.map((id) => ({ id, patch: { dashed } })),
  );
}

/** Whether every selected object is a box shape, which can switch to an ellipse and back. */
export function isShapeSelection(objects: readonly BoardObject[]): boolean {
  return (
    objects.length > 0 &&
    objects.every((object) => object.type === 'rect' || object.type === 'ellipse')
  );
}

export function ellipseState(objects: readonly BoardObject[]): ToggleState {
  return toggleState(objects.map((object) => object.type === 'ellipse'));
}

export function isArrowSelection(objects: readonly BoardObject[]): boolean {
  return objects.length > 0 && objects.every((object) => object.type === 'arrow');
}

/** Whether the selected arrows have a head at their end point. */
export function arrowheadState(objects: readonly BoardObject[]): ToggleState {
  return toggleState(objects.map((object) => object.type === 'arrow' && object.endArrowhead));
}

/** Sets the end arrowhead of every listed arrow in one transaction. */
export function setEndArrowhead(doc: Y.Doc, ids: readonly string[], endArrowhead: boolean): void {
  updateObjects(
    doc,
    ids.map((id) => ({ id, patch: { endArrowhead } })),
  );
}
