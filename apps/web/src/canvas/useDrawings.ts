import type { Drawing } from '@nook/shared';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import { PRESENCE_BROADCAST_INTERVAL, presenceBatchFor } from '@/presence/presenceBatch';
import {
  createRemoteDrawingStore,
  drawingForPresence,
  type RemoteDrawing,
} from './drawingPresence';
import { createThrottle, type Throttle } from './throttle';

export interface Drawings {
  /** This participant's stroke in progress, drawn locally on every move. */
  draft: Drawing | null;
  /** Sets the stroke in progress (the pen's `showDraft`), or clears it. */
  showDraft(drawing: Drawing | null): void;
  /** Others' strokes in progress, from their presence (AC-04). */
  remote: readonly RemoteDrawing[];
}

/** Clears this participant's broadcast drawing, including one still waiting to go out. */
function clearDrawing(awareness: Awareness) {
  presenceBatchFor(awareness).publish({ drawing: null });
}

/**
 * Strokes being drawn on the board. The local draft is shared through awareness at
 * 15 Hz (ephemeral, never persisted: PRD 4.4), in the same frames as the cursor; others'
 * come back the same way. The copy for presence is made once per broadcast, not per move.
 */
export function useDrawings(awareness: Awareness): Drawings {
  const [draft, setDraft] = useState<Drawing | null>(null);
  const broadcast = useRef<Throttle<Drawing> | null>(null);

  useEffect(() => {
    const batch = presenceBatchFor(awareness);
    const throttle = createThrottle(
      (drawing: Drawing) => batch.schedule({ drawing: drawingForPresence(drawing) }),
      PRESENCE_BROADCAST_INTERVAL,
    );
    broadcast.current = throttle;
    return () => {
      throttle.cancel();
      broadcast.current = null;
      clearDrawing(awareness);
    };
  }, [awareness]);

  const showDraft = useCallback(
    (drawing: Drawing | null) => {
      setDraft(drawing);
      if (drawing) {
        broadcast.current?.schedule(drawing);
      } else {
        broadcast.current?.cancel();
        clearDrawing(awareness);
      }
    },
    [awareness],
  );

  const store = useMemo(() => createRemoteDrawingStore(awareness), [awareness]);
  const remote = useSyncExternalStore(store.subscribe, store.getSnapshot);

  return { draft, showDraft, remote };
}
