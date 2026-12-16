import { describe, expect, it } from 'vitest';
import { GAP_ABOVE, GAP_BELOW, placeToolbar, TOOLBAR_MARGIN } from './toolbarPlacement';

const canvas = { width: 1000, height: 700 };
const toolbar = { width: 300, height: 48 };
const box = (minX: number, minY: number, maxX: number, maxY: number) => ({
  minX,
  minY,
  maxX,
  maxY,
});

describe('placeToolbar', () => {
  it('sits above the selection, aligned with its left edge', () => {
    expect(placeToolbar(box(200, 300, 400, 500), toolbar, canvas)).toEqual({
      left: 200,
      top: 300 - GAP_ABOVE - 48,
      side: 'above',
    });
  });

  it('flips below the selection when there is no room above', () => {
    expect(placeToolbar(box(200, 40, 400, 240), toolbar, canvas)).toEqual({
      left: 200,
      top: 240 + GAP_BELOW,
      side: 'below',
    });
  });

  it('pins to the top when there is room on neither side', () => {
    expect(placeToolbar(box(200, 20, 400, 690), toolbar, canvas)).toEqual({
      left: 200,
      top: TOOLBAR_MARGIN,
      side: 'pinned',
    });
  });

  it('stays inside the canvas horizontally', () => {
    expect(placeToolbar(box(-150, 300, 100, 500), toolbar, canvas)?.left).toBe(TOOLBAR_MARGIN);
    expect(placeToolbar(box(900, 300, 1100, 500), toolbar, canvas)?.left).toBe(
      1000 - 300 - TOOLBAR_MARGIN,
    );
    // Narrower than the toolbar: start at the left margin.
    expect(placeToolbar(box(100, 300, 200, 500), toolbar, { width: 250, height: 700 })?.left).toBe(
      TOOLBAR_MARGIN,
    );
  });

  it('hides while the selection is entirely off screen', () => {
    expect(placeToolbar(box(-400, 300, -10, 500), toolbar, canvas)).toBeNull();
    expect(placeToolbar(box(200, 710, 400, 900), toolbar, canvas)).toBeNull();
  });
});
