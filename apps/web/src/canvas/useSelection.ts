import { BoardDocError, type BoardObject } from '@nook/shared';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type * as Y from 'yjs';
import { historyFor } from '@/history/undoHistory';
import { isBoardKeyTarget } from './gestures';
import { runSelectionShortcut, selectionShortcut } from './selectionShortcuts';
import { exposeSelectionForTests } from './testHooks';

export interface SelectionOptions {
  doc: Y.Doc;
  objects: readonly BoardObject[];
  /** Take the selection's keyboard shortcuts (the board is open, joined and on select). */
  shortcuts: boolean;
  onError(error: BoardDocError): void;
}

/**
 * The local selection (CAN-02, CAN-05, CAN-06): ids of selected objects, which skip
 * any object that no longer exists, plus the window-level shortcuts that act on it
 * while focus is on the board, not on a control.
 * Selection is local UI state; remote participants see it through awareness (T22).
 * The shortcuts and the values they read are set in layout effects, so a key pressed
 * once a render is on screen acts on that render's objects and selection (issue 261).
 */
export function useSelection({ doc, objects, shortcuts, onError }: SelectionOptions) {
  const [chosen, select] = useState<readonly string[]>([]);
  const selection = useMemo(() => {
    const existing = new Set(objects.map((object) => object.id));
    const kept = chosen.filter((id) => existing.has(id));
    return kept.length === chosen.length ? chosen : kept;
  }, [chosen, objects]);

  const latest = useRef({ doc, objects, selection, onError });
  useLayoutEffect(() => {
    latest.current = { doc, objects, selection, onError };
  });

  useLayoutEffect(() => {
    if (!shortcuts) return;
    function onKeyDown(event: KeyboardEvent) {
      // Not `defaultPrevented`: keys a control handles never reach the board, and the
      // board's Backspace guard (useBoardFocus) stops only the browser's default.
      if (!isBoardKeyTarget(event.target)) return;
      const shortcut = selectionShortcut(event);
      if (!shortcut) return;
      const current = latest.current;
      if (shortcut.kind !== 'select-all' && current.selection.length === 0) return;
      event.preventDefault();
      const run = () =>
        runSelectionShortcut(current.doc, current.objects, current.selection, shortcut);
      try {
        // A burst of nudges undoes together, like a drag; the rest are steps of their own.
        const history = historyFor(current.doc);
        select(shortcut.kind === 'nudge' ? history.burst('nudge', run) : history.step(run));
      } catch (error) {
        if (!(error instanceof BoardDocError)) throw error;
        current.onError(error);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shortcuts]);

  useEffect(() => exposeSelectionForTests(selection), [selection]);

  return { selection, select };
}
