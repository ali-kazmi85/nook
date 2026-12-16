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

function overlaps(left: number, top: number, toolbar: Size, obstacle: Bounds): boolean {
  return (
    left < obstacle.maxX &&
    left + toolbar.width > obstacle.minX &&
    top < obstacle.maxY &&
    top + toolbar.height > obstacle.minY
  );
}

/**
 * Where the selection toolbar goes, in canvas pixels: above the selection's screen
 * bounds and aligned with its left edge (02-board-active.png), below it when there is
 * no room above, and pinned to the top when there is room on neither side. Kept inside
 * the canvas horizontally. Null when the selection is entirely off screen.
 *
 * `obstacles` are controls drawn over the canvas (the tool rail) that the toolbar must
 * not slide under (#83): it moves right past them if it fits, otherwise to the nearest
 * spot above or below them that is clear of every obstacle, preferring spots that
 * leave the selection and its handles uncovered.
 */
export function placeToolbar(
  selection: Bounds,
  toolbar: Size,
  canvas: Size,
  obstacles: readonly Bounds[] = [],
): ToolbarPlacement | null {
  const base = placeIgnoringObstacles(selection, toolbar, canvas);
  if (!base) return null;
  const blocked = (left: number, top: number) =>
    obstacles.some((obstacle) => overlaps(left, top, toolbar, obstacle));
  if (!blocked(base.left, base.top)) return base;

  const maxLeft = canvas.width - toolbar.width - TOOLBAR_MARGIN;
  for (const obstacle of obstacles) {
    const left = obstacle.maxX + TOOLBAR_MARGIN;
    if (left <= maxLeft && left > base.left && !blocked(left, base.top)) {
      return { ...base, left };
    }
  }

  const maxTop = canvas.height - toolbar.height - TOOLBAR_MARGIN;
  const handles = {
    minX: selection.minX,
    minY: selection.minY - GAP_ABOVE,
    maxX: selection.maxX,
    maxY: selection.maxY + GAP_BELOW,
  };
  const coversSelection = (top: number) => overlaps(base.left, top, toolbar, handles);
  const tops = obstacles
    .flatMap((obstacle) => [
      obstacle.minY - TOOLBAR_MARGIN - toolbar.height,
      obstacle.maxY + TOOLBAR_MARGIN,
    ])
    .filter((top) => top >= TOOLBAR_MARGIN && top <= maxTop && !blocked(base.left, top))
    // Nearest first, but never over the selection and its handles while another spot fits.
    .sort(
      (a, b) =>
        Number(coversSelection(a)) - Number(coversSelection(b)) ||
        Math.abs(a - base.top) - Math.abs(b - base.top),
    );
  const [top] = tops;
  if (top === undefined) return base;
  const side =
    top + toolbar.height <= selection.minY ? 'above' : top >= selection.maxY ? 'below' : 'pinned';
  return { left: base.left, top, side };
}

function placeIgnoringObstacles(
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
