import {
  drawingSchema,
  MAX_STROKE_POINTS,
  participantColorSchema,
  type Drawing,
  type ParticipantColor,
} from '@nook/shared';
import type { Awareness } from 'y-protocols/awareness';
import { simplifyIndices } from '@/tools/simplify';
import { roundHundredths as round } from './precision';

/**
 * A copy of a stroke in progress to publish as presence. A copy, because the pen keeps
 * appending to its own arrays; rounded to hundredths like a committed stroke, because
 * the whole stroke goes out on every tick; and simplified if it has outgrown the stroke
 * point limit, which presence enforces too.
 */
export function drawingForPresence(drawing: Drawing): Drawing {
  const keep = simplifyIndices(drawing.points, MAX_STROKE_POINTS);
  const copy: Drawing = {
    points: keep.flatMap((i) => [
      round(drawing.points[i * 2] ?? 0),
      round(drawing.points[i * 2 + 1] ?? 0),
    ]),
    color: drawing.color,
    width: drawing.width,
  };
  const { pressure } = drawing;
  if (pressure) copy.pressure = keep.map((i) => round(pressure[i] ?? 0.5));
  return copy;
}

export interface RemoteDrawing {
  clientId: number;
  drawing: Drawing;
  /** The drawer's participant color, which their stroke shows in until it lands (T21). */
  color: ParticipantColor | null;
}

const NONE: readonly RemoteDrawing[] = [];

/**
 * Strokes other participants are drawing right now, checked like any input (rule 5).
 * The same empty array whenever nobody is drawing.
 */
export function remoteDrawings(awareness: Awareness): readonly RemoteDrawing[] {
  const result: RemoteDrawing[] = [];
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === awareness.clientID) continue;
    const { drawing, color } = state as { drawing?: unknown; color?: unknown };
    const parsed = drawingSchema.safeParse(drawing);
    if (!parsed.success) continue;
    const tint = participantColorSchema.safeParse(color);
    result.push({ clientId, drawing: parsed.data, color: tint.success ? tint.data : null });
  }
  return result.length > 0 ? result : NONE;
}

interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}

/**
 * `remoteDrawings` as a `useSyncExternalStore` source. It changes only when others'
 * drawings may have: this participant's own presence updates, and others' while
 * nobody is drawing (cursors), leave it alone, so they don't re-render the canvas.
 */
export function createRemoteDrawingStore(awareness: Awareness) {
  let snapshot = remoteDrawings(awareness);
  return {
    subscribe(onChange: () => void): () => void {
      function onAwarenessChange({ added, updated, removed }: AwarenessChange) {
        const ids = [...added, ...updated, ...removed];
        if (ids.every((id) => id === awareness.clientID)) return;
        const next = remoteDrawings(awareness);
        if (next === NONE && snapshot === NONE) return;
        snapshot = next;
        onChange();
      }
      awareness.on('change', onAwarenessChange);
      return () => awareness.off('change', onAwarenessChange);
    },
    getSnapshot(): readonly RemoteDrawing[] {
      return snapshot;
    },
  };
}
