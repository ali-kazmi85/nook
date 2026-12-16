import {
  deleteObjects,
  duplicateObjects,
  getObject,
  updateObjects,
  type BoardObject,
} from '@nook/shared';
import type * as Y from 'yjs';
import type { KeyInput } from './gestures';

/** How far an arrow key nudges the selection, in canvas units; shift nudges further. */
export const NUDGE = 1;
export const SHIFT_NUDGE = 10;

export type SelectionShortcut =
  | { kind: 'delete' }
  | { kind: 'duplicate' }
  | { kind: 'select-all' }
  | { kind: 'nudge'; dx: number; dy: number };

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** The Latin letter typed with ⌘/Ctrl, or the physical key's on a non-Latin layout. */
function commandLetter({ key, code }: KeyInput): string {
  if (/^[a-z]$/i.test(key)) return key.toLowerCase();
  return /^Key([A-Z])$/.exec(code)?.[1]?.toLowerCase() ?? '';
}

/**
 * The selection shortcut a key press means (CAN-06): Delete/Backspace, ⌘D / Ctrl+D
 * duplicates, ⌘A / Ctrl+A selects all, and arrows nudge (shift for 10). Null for
 * anything else, so the key keeps its usual meaning.
 */
export function selectionShortcut(input: KeyInput): SelectionShortcut | null {
  const command = input.metaKey || input.ctrlKey;
  if (input.altKey) return null;
  if (command) {
    if (input.shiftKey) return null;
    const letter = commandLetter(input);
    if (letter === 'd') return { kind: 'duplicate' };
    if (letter === 'a') return { kind: 'select-all' };
    return null;
  }
  if ((input.key === 'Delete' || input.key === 'Backspace') && !input.shiftKey) {
    return { kind: 'delete' };
  }
  const arrow = ARROWS[input.key];
  if (!arrow) return null;
  const step = input.shiftKey ? SHIFT_NUDGE : NUDGE;
  return { kind: 'nudge', dx: arrow[0] * step, dy: arrow[1] * step };
}

/**
 * Runs a shortcut against the doc, each in one transaction, and returns the selection
 * after it. Throws `BoardDocError` when the doc refuses (a duplicate past the limit).
 */
export function runSelectionShortcut(
  doc: Y.Doc,
  objects: readonly BoardObject[],
  selection: readonly string[],
  shortcut: SelectionShortcut,
): readonly string[] {
  switch (shortcut.kind) {
    case 'select-all':
      return objects.map((object) => object.id);
    case 'delete':
      deleteObjects(doc, selection);
      return [];
    case 'duplicate':
      return duplicateObjects(doc, selection);
    case 'nudge': {
      const updates = selection.flatMap((id) => {
        const object = getObject(doc, id);
        if (!object) return [];
        return [{ id, patch: { x: object.x + shortcut.dx, y: object.y + shortcut.dy } }];
      });
      updateObjects(doc, updates);
      return selection;
    }
  }
}
