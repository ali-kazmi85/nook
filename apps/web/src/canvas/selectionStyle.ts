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
