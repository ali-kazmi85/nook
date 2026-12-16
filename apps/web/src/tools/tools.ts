import {
  TEXT_OBJECT_TYPES,
  type BoardDocError,
  type BoardObject,
  type Drawing,
  type NewBoardObject,
} from '@nook/shared';
import type * as Y from 'yjs';
import type { Bounds, Point } from '@/canvas/camera';
import { objectAt } from '@/canvas/hitTest';
import type { PreviewObjects } from '@/canvas/liveEdit';
import { createArrowHandlers } from './arrow';
import { createEraserHandlers } from './eraser';
import { createPenHandlers } from './pen';
import { createSelectHandlers } from './select';
import { createShapeHandlers } from './shape';
import { createNote } from './sticky';
import { textPointerUp } from './text';

export type ToolId =
  'select' | 'hand' | 'pen' | 'eraser' | 'text' | 'sticky' | 'rectangle' | 'arrow';

/** A pointer event on the canvas, in both screen (canvas element) and world coordinates. */
export interface ToolPointerEvent {
  pointerId: number;
  button: number;
  screen: Point;
  world: Point;
  shiftKey: boolean;
  /** The camera zoom, to turn on-screen distances into world units. */
  zoom: number;
  /** Pen pressure from 0 to 1, or null for input without it (mouse, touch, trackpad). */
  pressure: number | null;
}

/** What a tool can read and do while handling a canvas event. */
export interface ToolContext {
  doc: Y.Doc;
  /** The board's objects, back to front. */
  objects: readonly BoardObject[];
  /** Opens the in-place editor for an object's text. */
  edit(id: string): void;
  setTool(id: ToolId): void;
  /** Ids of the selected objects. */
  selection: readonly string[];
  select(ids: readonly string[]): void;
  /** Draws the selection marquee (world coordinates), or removes it. */
  showMarquee(marquee: Bounds | null): void;
  /** Shows a gesture's objects in place of the doc's until it ends (`LiveEdit`). */
  preview: PreviewObjects;
  /** A change made outside a handler (a throttled live edit) was refused by the doc. */
  fail(error: BoardDocError): void;
  /** Draws the stroke being drawn and shows it to others (AC-04), or removes it. */
  showDraft(drawing: Drawing | null): void;
  /** Draws the shape or arrow being dragged out (local only), or removes it. */
  showShapeDraft(object: NewBoardObject | null): void;
}

/**
 * The tool interface (architecture, "Client architecture"): each tool is a small state
 * machine driven by canvas pointer events, with its own cursor and shortcut.
 */
export interface Tool {
  id: ToolId;
  label: string;
  /** The single key (no modifiers) that activates the tool, shown in its tooltip. */
  shortcut: string;
  /** CSS cursor over the canvas while the tool is active. */
  cursor: string;
  onPointerDown?(event: ToolPointerEvent, context: ToolContext): void;
  onPointerMove?(event: ToolPointerEvent, context: ToolContext): void;
  onPointerUp?(event: ToolPointerEvent, context: ToolContext): void;
  /**
   * The gesture ended without a release on the canvas: `released` over the rail, top
   * bar or a control, or outside the window; otherwise cancelled by the browser,
   * turned into a pinch or cut short by unmounting. Tools drop any half-made state here.
   */
  onPointerCancel?(event: ToolPointerEvent, context: ToolContext, released: boolean): void;
  onDoubleClick?(event: ToolPointerEvent, context: ToolContext): void;
}

/**
 * Double-click: edit the text of the note, text box or shape label under the pointer,
 * or add a note on empty canvas (T12, T16).
 */
function selectDoubleClick(event: ToolPointerEvent, context: ToolContext): void {
  const hit = objectAt(context.objects, event.world);
  if (hit && TEXT_OBJECT_TYPES.has(hit.type)) context.edit(hit.id);
  else if (!hit) context.edit(createNote(context.doc, event.world));
}

/** A click adds a note there and opens it for typing; the rail goes back to select. */
function stickyPointerUp(event: ToolPointerEvent, context: ToolContext): void {
  if (event.button !== 0) return;
  const id = createNote(context.doc, event.world);
  context.setTool('select');
  context.edit(id);
}

/** The rail's tools, in design order (design system, "Left tool rail"). */
export const TOOLS: readonly Tool[] = [
  {
    id: 'select',
    label: 'Select',
    shortcut: 'V',
    cursor: 'default',
    ...createSelectHandlers(),
    onDoubleClick: selectDoubleClick,
  },
  { id: 'hand', label: 'Hand', shortcut: 'H', cursor: 'grab' },
  { id: 'pen', label: 'Pen', shortcut: 'P', cursor: 'crosshair', ...createPenHandlers() },
  { id: 'eraser', label: 'Eraser', shortcut: 'E', cursor: 'cell', ...createEraserHandlers() },
  { id: 'text', label: 'Text', shortcut: 'T', cursor: 'text', onPointerUp: textPointerUp },
  {
    id: 'sticky',
    label: 'Sticky note',
    shortcut: 'S',
    cursor: 'crosshair',
    onPointerUp: stickyPointerUp,
  },
  {
    id: 'rectangle',
    label: 'Rectangle',
    shortcut: 'R',
    cursor: 'crosshair',
    ...createShapeHandlers(),
  },
  { id: 'arrow', label: 'Arrow', shortcut: 'A', cursor: 'crosshair', ...createArrowHandlers() },
];

export const DEFAULT_TOOL: ToolId = 'select';

export function toolById(id: ToolId): Tool {
  const tool = TOOLS.find((candidate) => candidate.id === id);
  if (!tool) throw new Error(`Unknown tool: ${id}`);
  return tool;
}
