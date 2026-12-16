import { commandLetter, type KeyInput } from '@/canvas/gestures';

export type UndoShortcut = 'undo' | 'redo';

/** ⌘Z / Ctrl+Z undoes; ⇧⌘Z / Ctrl+Shift+Z and ⌘Y / Ctrl+Y redo. Null for anything else. */
export function undoShortcut(input: KeyInput): UndoShortcut | null {
  if (!(input.metaKey || input.ctrlKey) || input.altKey) return null;
  const letter = commandLetter(input);
  if (letter === 'z') return input.shiftKey ? 'redo' : 'undo';
  if (letter === 'y' && !input.shiftKey) return 'redo';
  return null;
}
