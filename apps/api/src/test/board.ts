import { createObject, getObjectsMap, type NewBoardObject } from '@nook/shared';
import type * as Y from 'yjs';

/** Adds a sticky note through the shared helpers, like the canvas does. */
export function addNote(doc: Y.Doc, text: string, x = 0): string {
  const note: NewBoardObject = {
    type: 'sticky',
    x,
    y: 0,
    w: 200,
    h: 200,
    rotation: 0,
    text,
    color: 'butter',
    fontSize: 16,
  };
  return createObject(doc, note);
}

/** Sticky-note texts on a board, sorted, for convergence checks. */
export function noteTexts(doc: Y.Doc): string[] {
  return [...getObjectsMap(doc).values()].map((map) => String(map.get('text') ?? '')).sort();
}
