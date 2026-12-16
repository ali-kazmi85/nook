import type { Drawing } from '@nook/shared';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import {
  createRemoteDrawingStore,
  DRAWING_BROADCAST_INTERVAL,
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

/** Clears this participant's broadcast drawing, unless the awareness has gone. */
function clearDrawing(awareness: Awareness) {
  if (awareness.getLocalState()?.drawing != null) awareness.setLocalStateField('drawing', null);
}

/**
 * Strokes being drawn on the board. The local draft is shared through awareness at
 * 15 Hz (ephemeral, never persisted: PRD 4.4); others' come back the same way.
 */
export function useDrawings(awareness: Awareness): Drawings {
  const [draft, setDraft] = useState<Drawing | null>(null);
  const broadcast = useRef<Throttle<Drawing> | null>(null);

  useEffect(() => {
    const throttle = createThrottle(
      (drawing: Drawing) => awareness.setLocalStateField('drawing', drawingForPresence(drawing)),
      DRAWING_BROADCAST_INTERVAL,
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
