import { useLayoutEffect, useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import { isTypingTarget } from '@/canvas/gestures';
import { historyFor, type UndoHistory, type UndoState } from './undoHistory';
import { undoShortcut } from './undoShortcut';

export interface Undo extends UndoState {
  undo(): void;
  redo(): void;
}

/**
 * This participant's undo and redo for the board (CAN-07): whether each is possible,
 * and ⌘Z / ⇧⌘Z / ⌘Y on the window while `shortcuts` is on. Keys typed into a text
 * field keep the field's own undo. The listener attaches in a layout effect, so it is in
 * place by the time the render that turns `shortcuts` on is on screen (issue 261).
 */
export function useUndo(doc: Y.Doc, shortcuts: boolean): Undo {
  const history: UndoHistory = historyFor(doc);
  const state = useSyncExternalStore(history.subscribe, history.getSnapshot);

  useLayoutEffect(() => {
    if (!shortcuts) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || isTypingTarget(event.target)) return;
      const shortcut = undoShortcut(event);
      if (!shortcut) return;
      event.preventDefault();
      if (shortcut === 'undo') history.undo();
      else history.redo();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [history, shortcuts]);

  return {
    ...state,
    undo: () => history.undo(),
    redo: () => history.redo(),
  };
}
