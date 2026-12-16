import {
  createObject,
  LOCAL_ORIGIN,
  MAX_STROKE_POINTS,
  type Drawing,
  type InkColor,
  type NewBoardObject,
} from '@nook/shared';
import { simplifyIndices } from './simplify';
import type { ToolContext, ToolPointerEvent } from './tools';

/** New strokes are drawn in clay, like the annotation in the design (02-board-active). */
export const PEN_COLOR: InkColor = 'clay';
export const PEN_WIDTH = 3;
/** Pointer moves shorter than this (CSS pixels) add no point. */
const MIN_STEP = 1;

/**
 * Coordinates are stored to a hundredth of a world unit, which no zoom level shows.
 * Adding 0 turns a rounded -0 into 0.
 */
const round = (value: number) => Math.round(value * 100) / 100 + 0;

/**
 * The board object for a finished drawing (world coordinates): its points relative to
 * the first one, simplified with RDP to at most `MAX_STROKE_POINTS` (ADR-007).
 */
export function newStroke(drawing: Drawing): NewBoardObject {
  const keep = simplifyIndices(drawing.points, MAX_STROKE_POINTS);
  const x = drawing.points[0] ?? 0;
  const y = drawing.points[1] ?? 0;
  const points = keep.flatMap((i) => [
    round((drawing.points[i * 2] ?? 0) - x),
    round((drawing.points[i * 2 + 1] ?? 0) - y),
  ]);
  const stroke: NewBoardObject = {
    type: 'stroke',
    x: round(x),
    y: round(y),
    rotation: 0,
    points,
    color: drawing.color,
    width: drawing.width,
  };
  const { pressure } = drawing;
  if (pressure) stroke.pressure = keep.map((i) => round(pressure[i] ?? 0.5));
  return stroke;
}

/**
 * The pen (PRD 4.3, freehand drawing): a press starts a stroke, moves add points, and
 * the release commits it as one `stroke` object. Until then the stroke is only a draft,
 * drawn locally and shown to others through presence. A release off the canvas still
 * commits; a browser cancel or a pinch drops it. One module-level instance, like select.
 */
export function createPenHandlers() {
  let drawing: Drawing | null = null;

  function commit(context: ToolContext) {
    const finished = drawing;
    drawing = null;
    context.showDraft(null);
    if (finished) createObject(context.doc, newStroke(finished), LOCAL_ORIGIN);
  }

  return {
    onPointerDown(event: ToolPointerEvent, context: ToolContext) {
      drawing = {
        points: [event.world.x, event.world.y],
        color: PEN_COLOR,
        width: PEN_WIDTH,
      };
      if (event.pressure !== null) drawing.pressure = [event.pressure];
      context.showDraft(drawing);
    },

    onPointerMove(event: ToolPointerEvent, context: ToolContext) {
      if (!drawing) return;
      const { points, pressure } = drawing;
      const lastX = points[points.length - 2] ?? 0;
      const lastY = points[points.length - 1] ?? 0;
      const step = Math.hypot(event.world.x - lastX, event.world.y - lastY) * event.zoom;
      if (step < MIN_STEP) return;
      // Appended in place (copying on every move would be quadratic in long strokes);
      // the new wrapper tells React there is something new to draw.
      points.push(event.world.x, event.world.y);
      pressure?.push(event.pressure ?? 0.5);
      drawing = { ...drawing };
      context.showDraft(drawing);
    },

    onPointerUp(_event: ToolPointerEvent, context: ToolContext) {
      commit(context);
    },

    onPointerCancel(_event: ToolPointerEvent, context: ToolContext, released: boolean) {
      if (released) {
        commit(context);
        return;
      }
      drawing = null;
      context.showDraft(null);
    },
  };
}
