import type { Bounds, Size } from './camera';

/** Space kept between the toolbar and the canvas edges, in CSS pixels. */
export const TOOLBAR_MARGIN = 8;
/** Gap above the selection: clears the Transformer's rotate handle (24px out, 10px wide). */
export const GAP_ABOVE = 36;
/** Gap below the selection: clears the corner handles. */
export const GAP_BELOW = 12;

export interface ToolbarPlacement {
  left: number;
  top: number;
  side: 'above' | 'below' | 'pinned';
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Where the selection toolbar goes, in canvas pixels: above the selection's screen
 * bounds and aligned with its left edge (02-board-active.png), below it when there is
 * no room above, and pinned to the top when there is room on neither side. Kept inside
 * the canvas horizontally. Null when the selection is entirely off screen.
 */
export function placeToolbar(
  selection: Bounds,
  toolbar: Size,
  canvas: Size,
): ToolbarPlacement | null {
  const offScreen =
    selection.maxX < 0 ||
    selection.maxY < 0 ||
    selection.minX > canvas.width ||
    selection.minY > canvas.height;
  if (offScreen) return null;
  const left = clamp(
    selection.minX,
    TOOLBAR_MARGIN,
    Math.max(TOOLBAR_MARGIN, canvas.width - toolbar.width - TOOLBAR_MARGIN),
  );
  const above = selection.minY - GAP_ABOVE - toolbar.height;
  if (above >= TOOLBAR_MARGIN) return { left, top: above, side: 'above' };
  const below = selection.maxY + GAP_BELOW;
  if (below + toolbar.height <= canvas.height - TOOLBAR_MARGIN) {
    return { left, top: below, side: 'below' };
  }
  return { left, top: TOOLBAR_MARGIN, side: 'pinned' };
}
