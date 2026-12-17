import { useEffect } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import { presenceBatchFor } from './presenceBatch';

/**
 * Shares what this participant has selected and whose text they are editing, for
 * others to show (RT-05), batched like the cursor: a marquee drag changes the selection
 * on every move. Both are presence only: never part of the board.
 */
export function useSelectionPresence(
  awareness: Awareness,
  selection: readonly string[],
  editingId: string | null,
): void {
  useEffect(() => {
    presenceBatchFor(awareness).schedule({ selection: [...selection] });
  }, [awareness, selection]);

  useEffect(() => {
    presenceBatchFor(awareness).schedule({ editing: editingId });
  }, [awareness, editingId]);
}
