import type { Point } from '@/canvas/camera';

export type ToolId =
  'select' | 'hand' | 'pen' | 'eraser' | 'text' | 'sticky' | 'rectangle' | 'arrow';

/** A pointer event on the canvas, in both screen (canvas element) and world coordinates. */
export interface ToolPointerEvent {
  pointerId: number;
  button: number;
  screen: Point;
  world: Point;
  shiftKey: boolean;
}

/**
 * The tool interface (architecture, "Client architecture"): each tool is a small state
 * machine driven by canvas pointer events, with its own cursor and shortcut. Tools that
 * create objects add their handlers in their own tasks (T12, T15, T16).
 */
export interface Tool {
  id: ToolId;
  label: string;
  /** The single key (no modifiers) that activates the tool, shown in its tooltip. */
  shortcut: string;
  /** CSS cursor over the canvas while the tool is active. */
  cursor: string;
  onPointerDown?(event: ToolPointerEvent): void;
  onPointerMove?(event: ToolPointerEvent): void;
  onPointerUp?(event: ToolPointerEvent): void;
}

/** The rail's tools, in design order (design system, "Left tool rail"). */
export const TOOLS: readonly Tool[] = [
  { id: 'select', label: 'Select', shortcut: 'V', cursor: 'default' },
  { id: 'hand', label: 'Hand', shortcut: 'H', cursor: 'grab' },
  { id: 'pen', label: 'Pen', shortcut: 'P', cursor: 'crosshair' },
  { id: 'eraser', label: 'Eraser', shortcut: 'E', cursor: 'cell' },
  { id: 'text', label: 'Text', shortcut: 'T', cursor: 'text' },
  { id: 'sticky', label: 'Sticky note', shortcut: 'S', cursor: 'crosshair' },
  { id: 'rectangle', label: 'Rectangle', shortcut: 'R', cursor: 'crosshair' },
  { id: 'arrow', label: 'Arrow', shortcut: 'A', cursor: 'crosshair' },
];

export const DEFAULT_TOOL: ToolId = 'select';

export function toolById(id: ToolId): Tool {
  const tool = TOOLS.find((candidate) => candidate.id === id);
  if (!tool) throw new Error(`Unknown tool: ${id}`);
  return tool;
}
