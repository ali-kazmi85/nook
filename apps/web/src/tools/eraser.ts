import { deleteObjects, LOCAL_ORIGIN } from '@nook/shared';
import type { Point } from '@/canvas/camera';
import { strokesErased } from '@/canvas/strokeHit';
import type { ToolContext, ToolPointerEvent } from './tools';

/** How close (CSS pixels) the eraser must pass to a stroke's ink to erase it. */
export const ERASER_TOLERANCE = 8;

/**
 * The eraser (PRD 4.3): press and drag, and every stroke the pointer passes over is
 * deleted as it goes. Notes, text and shapes are left alone. One module-level
 * instance, like select.
 */
export function createEraserHandlers() {
  let last: Point | null = null;

  function erase(from: Point, event: ToolPointerEvent, context: ToolContext) {
    const ids = strokesErased(context.objects, from, event.world, ERASER_TOLERANCE / event.zoom);
    if (ids.length > 0) deleteObjects(context.doc, ids, LOCAL_ORIGIN);
  }

  return {
    onPointerDown(event: ToolPointerEvent, context: ToolContext) {
      last = event.world;
      erase(last, event, context);
    },

    onPointerMove(event: ToolPointerEvent, context: ToolContext) {
      if (!last) return;
      const from = last;
      last = event.world;
      erase(from, event, context);
    },

    onPointerUp() {
      last = null;
    },

    /** What was erased stays erased. */
    onPointerCancel() {
      last = null;
    },
  };
}
