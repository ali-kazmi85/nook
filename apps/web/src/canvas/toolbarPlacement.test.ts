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

  describe('around the tool rail (#83)', () => {
    // The rail at 390x844: x 24-90, most of the board's height.
    const phone = { width: 390, height: 772 };
    const rail = { minX: 24, minY: 96, maxX: 90, maxY: 676 };
    const wide = { width: 343, height: 50 };

    it('leaves a placement that clears the rail alone', () => {
      expect(placeToolbar(box(200, 300, 300, 380), toolbar, canvas, [rail])).toEqual(
        placeToolbar(box(200, 300, 300, 380), toolbar, canvas),
      );
    });

    it('moves right past the rail when the toolbar fits there', () => {
      expect(placeToolbar(box(40, 300, 200, 380), toolbar, canvas, [rail])).toMatchObject({
        left: 90 + TOOLBAR_MARGIN,
        top: 300 - GAP_ABOVE - 48,
        side: 'above',
      });
    });

    it('moves above or below the rail, whichever is nearer, when it cannot fit beside it', () => {
      // Wanted at 300 - 36 - 50 = 214: above the rail (38) is nearer than below it (684).
      expect(placeToolbar(box(100, 300, 300, 380), wide, phone, [rail])).toEqual({
        left: 39,
        top: 96 - TOOLBAR_MARGIN - 50,
        side: 'above',
      });
      // Wanted at 600 - 86 = 514: below the rail is nearer.
      expect(placeToolbar(box(100, 600, 300, 640), wide, phone, [rail])).toEqual({
        left: 39,
        top: 676 + TOOLBAR_MARGIN,
        side: 'below',
      });
    });

    it('never lands under the zoom controls below the rail', () => {
      // The zoom card at 390x844: bottom right, x 146-366, y 690-748.
      const zoom = { minX: 146, minY: 690, maxX: 366, maxY: 748 };
      expect(placeToolbar(box(100, 600, 300, 640), wide, phone, [rail, zoom])).toEqual({
        left: 39,
        top: 96 - TOOLBAR_MARGIN - 50,
        side: 'above',
      });
    });

    it('prefers a spot that leaves the selection and its handles uncovered', () => {
      // Wanted below the selection at 152, inside the rail. Above the rail (38) is nearer
      // but would cover the selection and its rotate handle, so it goes below the rail.
      expect(placeToolbar(box(100, 60, 300, 140), wide, phone, [rail])).toEqual({
        left: 39,
        top: 676 + TOOLBAR_MARGIN,
        side: 'below',
      });
      // When covering it is the only clear spot, it still takes it rather than the rail.
      const lowRail = { ...rail, maxY: 772 };
      expect(placeToolbar(box(100, 60, 300, 140), wide, phone, [lowRail])).toMatchObject({
        top: 96 - TOOLBAR_MARGIN - 50,
        side: 'pinned',
      });
    });

    it('stays put when there is no clear spot', () => {
      const tall = { minX: 24, minY: 0, maxX: 90, maxY: 772 };
      expect(placeToolbar(box(100, 300, 300, 380), wide, phone, [tall])).toEqual(
        placeToolbar(box(100, 300, 300, 380), wide, phone),
      );
    });
  });
});
