import type { BoardObject } from '@nook/shared';
import type { Point } from '@/canvas/camera';
import { objectAt } from '@/canvas/hitTest';
import { LiveEdit } from '@/canvas/liveEdit';
import { idsInMarquee, moveObject } from '@/canvas/transform';
import type { ToolContext, ToolPointerEvent } from './tools';

/** How far (CSS pixels) a press travels before it counts as a drag rather than a click. */
export const DRAG_THRESHOLD = 3;

type SelectGesture =
  | {
      kind: 'move';
      start: ToolPointerEvent;
      ids: readonly string[];
      /** A plain click on part of a multi-selection selects just that object on release. */
      collapseTo: string | null;
      edit: LiveEdit | null;
    }
  | { kind: 'marquee'; start: ToolPointerEvent; keep: readonly string[]; active: boolean };

/** Whether a press has moved far enough on screen to count as a drag. */
export function travelled(from: Point, to: Point): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) >= DRAG_THRESHOLD;
}

function startMove(ids: readonly string[], context: ToolContext): LiveEdit {
  const wanted = new Set(ids);
  const base = new Map<string, BoardObject>();
  for (const object of context.objects) if (wanted.has(object.id)) base.set(object.id, object);
  return new LiveEdit(context.doc, base, context.preview, context.fail);
}

/**
 * The select tool's pointer gestures (CAN-02, CAN-03, CAN-05): click selects, shift-click
 * toggles, a press on empty canvas deselects and drags out a marquee, and a drag on a
 * selected object moves the whole selection. `TOOLS` holds a single module-level
 * instance; that is safe because only one canvas is mounted at a time and its open
 * gesture is aborted on unmount (`useToolPointer`).
 */
export function createSelectHandlers() {
  let gesture: SelectGesture | null = null;

  function end(context: ToolContext, released: boolean) {
    const current = gesture;
    gesture = null;
    if (current?.kind === 'move') {
      if (current.edit) current.edit.end();
      else if (released && current.collapseTo) context.select([current.collapseTo]);
    } else if (current?.kind === 'marquee') {
      context.showMarquee(null);
    }
  }

  return {
    onPointerDown(event: ToolPointerEvent, context: ToolContext) {
      end(context, false);
      const selection = context.selection;
      const hit = objectAt(context.objects, event.world);
      if (!hit) {
        if (!event.shiftKey) context.select([]);
        gesture = {
          kind: 'marquee',
          start: event,
          keep: event.shiftKey ? selection : [],
          active: false,
        };
        return;
      }
      const selected = selection.includes(hit.id);
      if (event.shiftKey && selected) {
        context.select(selection.filter((id) => id !== hit.id));
        return;
      }
      const ids = selected ? selection : event.shiftKey ? [...selection, hit.id] : [hit.id];
      context.select(ids);
      const collapseTo = !event.shiftKey && selected && selection.length > 1 ? hit.id : null;
      gesture = { kind: 'move', start: event, ids, collapseTo, edit: null };
    },

    onPointerMove(event: ToolPointerEvent, context: ToolContext) {
      if (gesture?.kind === 'move') {
        if (!gesture.edit && !travelled(gesture.start.screen, event.screen)) return;
        gesture.edit ??= startMove(gesture.ids, context);
        const dx = event.world.x - gesture.start.world.x;
        const dy = event.world.y - gesture.start.world.y;
        const moved = new Map<string, BoardObject>();
        for (const id of gesture.ids) {
          const base = gesture.edit.base.get(id);
          if (base) moved.set(id, moveObject(base, dx, dy));
        }
        gesture.edit.update(moved);
      } else if (gesture?.kind === 'marquee') {
        if (!gesture.active && !travelled(gesture.start.screen, event.screen)) return;
        gesture.active = true;
        const { world: a } = gesture.start;
        const b = event.world;
        const marquee = {
          minX: Math.min(a.x, b.x),
          minY: Math.min(a.y, b.y),
          maxX: Math.max(a.x, b.x),
          maxY: Math.max(a.y, b.y),
        };
        context.showMarquee(marquee);
        const inside = idsInMarquee(context.objects, marquee);
        context.select([...new Set([...gesture.keep, ...inside])]);
      }
    },

    onPointerUp(_event: ToolPointerEvent, context: ToolContext) {
      end(context, true);
    },

    /** Released off the canvas or cancelled: a move keeps where it got to. */
    onPointerCancel(_event: ToolPointerEvent, context: ToolContext) {
      end(context, false);
    },
  };
}
