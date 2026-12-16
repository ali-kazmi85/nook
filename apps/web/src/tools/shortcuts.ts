import { isTypingTarget, type KeyInput } from '@/canvas/gestures';
import { TOOLS, type ToolId } from './tools';

export interface ShortcutContext {
  /** Where the key event came from; shortcuts never fire while typing in a field. */
  target: EventTarget | null;
  /** Something on the canvas is being edited (a note's or text's in-place editor). */
  editing: boolean;
}

const BY_KEY = new Map(TOOLS.map((tool) => [tool.shortcut.toLowerCase(), tool.id]));

/**
 * The Latin letter a key types, or, for a non-Latin letter (Cyrillic, Greek…), the
 * letter on that physical key (`KeyV` → `v`). Punctuation never falls back, so `.` on
 * Dvorak's KeyE doesn't pick the eraser.
 */
function letterOf({ key, code }: KeyInput): string {
  if (/^[a-z]$/i.test(key)) return key.toLowerCase();
  if (!/^\p{L}$/u.test(key)) return '';
  const match = /^Key([A-Z])$/.exec(code);
  return match?.[1]?.toLowerCase() ?? '';
}

/**
 * The tool a key press activates, or null. Only bare letters count: anything with
 * ⌘/Ctrl/Alt/Shift belongs to the browser or to other shortcuts (⌘0, ⇧1 zoom), and
 * nothing fires while the user types in a field or edits on the canvas.
 */
export function toolShortcut(input: KeyInput, context: ShortcutContext): ToolId | null {
  if (input.ctrlKey || input.metaKey || input.altKey || input.shiftKey) return null;
  if (context.editing || isTypingTarget(context.target)) return null;
  return BY_KEY.get(letterOf(input)) ?? null;
}
