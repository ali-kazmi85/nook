import { createObject, LOCAL_ORIGIN, type NewBoardObject } from '@nook/shared';
import { travelled } from './select';
import type { ToolContext, ToolPointerEvent } from './tools';

/** How a drag-to-create tool turns a press into an object. */
export interface DragCreateSpec {
  /** The object a drag from `start` to `end` makes. */
  drag(start: ToolPointerEvent, end: ToolPointerEvent): NewBoardObject;
  /** The object a click at `start` makes, or null if a click makes nothing. */
  click(start: ToolPointerEvent): NewBoardObject | null;
}

/**
 * Handlers for tools that drag out a new object (rectangle, arrow): the object shows as
 * a local draft while dragging and is created on release, then selected with the rail
 * back on select so its contextual toolbar shows. A drag released off the canvas still
 * creates; a browser cancel or a pinch drops it. One module-level instance per tool,
 * like select.
 */
export function createDragHandlers(spec: DragCreateSpec) {
  let start: ToolPointerEvent | null = null;
  let dragging = false;

  function finish(object: NewBoardObject | null, context: ToolContext) {
    start = null;
    dragging = false;
    context.showShapeDraft(null);
    if (!object) return;
    const id = createObject(context.doc, object, LOCAL_ORIGIN);
    context.setTool('select');
    context.select([id]);
  }

  return {
    onPointerDown(event: ToolPointerEvent, context: ToolContext) {
      finish(null, context);
      start = event;
    },

    onPointerMove(event: ToolPointerEvent, context: ToolContext) {
      if (!start) return;
      if (!dragging && !travelled(start.screen, event.screen)) return;
      dragging = true;
      context.showShapeDraft(spec.drag(start, event));
    },

    onPointerUp(event: ToolPointerEvent, context: ToolContext) {
      if (!start) return;
      const dragged = dragging || travelled(start.screen, event.screen);
      finish(dragged ? spec.drag(start, event) : spec.click(start), context);
    },

    onPointerCancel(event: ToolPointerEvent, context: ToolContext, released: boolean) {
      finish(start && dragging && released ? spec.drag(start, event) : null, context);
    },
  };
}
