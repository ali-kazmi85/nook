import { createObject, DEFAULT_NOTE_COLOR, LOCAL_ORIGIN, type NewBoardObject } from '@nook/shared';
import type * as Y from 'yjs';
import type { Point } from '@/canvas/camera';
import { FONT_SIZES } from '@/canvas/selectionStyle';

export const NOTE_SIZE = 200;
export const NOTE_FONT_SIZE = FONT_SIZES.m;
/** New notes get a random tilt within ±this many degrees (design system, "Sticky notes"). */
export const NOTE_MAX_TILT = 2;

/** A new empty note centred on `center`, with a small random tilt. `random` is in [0, 1). */
export function newNote(center: Point, random: () => number = Math.random): NewBoardObject {
  return {
    type: 'sticky',
    x: center.x - NOTE_SIZE / 2,
    y: center.y - NOTE_SIZE / 2,
    w: NOTE_SIZE,
    h: NOTE_SIZE,
    rotation: (random() * 2 - 1) * NOTE_MAX_TILT,
    text: '',
    color: DEFAULT_NOTE_COLOR,
    fontSize: NOTE_FONT_SIZE,
  };
}

/** Adds a new note centred on a world point and returns its id. */
export function createNote(doc: Y.Doc, center: Point): string {
  return createObject(doc, newNote(center), LOCAL_ORIGIN);
}
