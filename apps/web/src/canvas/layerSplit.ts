import type { BoardObject } from '@nook/shared';
import { cachedObjectBounds, intersects } from './bounds';
import type { Bounds } from './camera';
import { NOTE_SHADOW } from './objectStyle';
import { createListStabilizer } from './stableList';

/**
 * How far past its bounds an object can paint, in world units: a note's shadow reaches
 * its blur plus its offset. Overlap is judged with this margin, so a shadow that only
 * nearly touches another object still keeps the two in drawing order.
 */
export const PAINT_MARGIN = NOTE_SHADOW.blur + NOTE_SHADOW.offsetY;
/**
 * Drawing cost of a note, box or text against a freehand point: a text run and a shadow.
 * Also the least any object weighs, so the budget bounds how many objects are live too.
 */
const SHAPE_WEIGHT = 50;
/**
 * The most the live layer holds before it folds into the settled one, in freehand points
 * (`objectWeight`): ten strokes at the point limit, a few milliseconds to draw.
 */
export const LIVE_BUDGET = 20_000;

/** The objects to draw, split between two canvases (issue 177). Each back to front. */
export interface LayerSplit {
  /** Objects that haven't changed lately, drawn first. */
  settled: readonly BoardObject[];
  /** Recently changed objects and every object in front of them that they overlap. */
  live: readonly BoardObject[];
}

export interface LayerSplitInput {
  /** Every object as drawn, back to front. Unchanged objects keep their identity. */
  drawn: readonly BoardObject[];
  /** The ones on screen (culled from `drawn`), back to front. */
  visible: readonly BoardObject[];
  /**
   * Changes whenever the canvas's camera or size does, or its doc. Konva then redraws
   * every layer, so the live layer folds into the settled one at no extra cost.
   */
  view: unknown;
  /**
   * The doc is still loading (from the offline cache, until the first sync). What arrives
   * then is the board as found, not a change: every call settles everything, as a new
   * view does, so the board lands settled.
   */
  loading?: boolean;
}

/**
 * Roughly what an object costs to draw, in freehand points, and never less than a note:
 * splitting costs time per live object too, however few points it has.
 */
export function objectWeight(object: BoardObject): number {
  return 'points' in object ? Math.max(SHAPE_WEIGHT, object.points.length / 2) : SHAPE_WEIGHT;
}

function weightOf(objects: readonly BoardObject[]): number {
  return objects.reduce((sum, object) => sum + objectWeight(object), 0);
}

function padded(bounds: Bounds): Bounds {
  return {
    minX: bounds.minX - PAINT_MARGIN,
    minY: bounds.minY - PAINT_MARGIN,
    maxX: bounds.maxX + PAINT_MARGIN,
    maxY: bounds.maxY + PAINT_MARGIN,
  };
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * Splits `visible` so the live layer, drawn on top, holds the `seeds` and every object in
 * front of a live object that overlaps it. No settled object then overlaps a live object
 * behind it, so drawing the two layers one over the other keeps the z-order.
 */
export function splitLayers(
  visible: readonly BoardObject[],
  seeds: ReadonlySet<string>,
): LayerSplit {
  const settled: BoardObject[] = [];
  const live: BoardObject[] = [];
  const liveBounds: Bounds[] = [];
  for (const object of visible) {
    const bounds = cachedObjectBounds(object);
    if (seeds.has(object.id) || liveBounds.some((other) => intersects(other, bounds))) {
      live.push(object);
      liveBounds.push(padded(bounds));
    } else {
      settled.push(object);
    }
  }
  return { settled, live };
}

/**
 * Decides, on each render, which objects go on the live layer (issue 177). Konva redraws a whole
 * layer when any node in it changes, so a change redraws only the layer holding it: the
 * objects that changed since the last call join the live layer, and the settled layer,
 * which holds everything else, is left alone.
 *
 * The live layer folds back into the settled one (its objects become settled) whenever
 * the settled layer redraws anyway: the view changed (the first call included), the doc
 * is still loading, or a
 * change moves an object out of it or removes one. It also folds once it outgrows
 * `budget`. After a fold for a change it keeps only the objects that just changed,
 * unless they alone outweigh the budget; after a new view it keeps none.
 *
 * Keeps state between calls: one splitter per canvas. Calling it again with the same
 * input returns the same split, with the same arrays.
 */
export function createLayerSplitter(budget = LIVE_BUDGET): (input: LayerSplitInput) => LayerSplit {
  let known = new Map<string, BoardObject>();
  let seeds = new Set<string>();
  let lastView: unknown = Symbol('no view yet');
  const stableLive = createListStabilizer<BoardObject>();
  let lastSettled: readonly BoardObject[] = [];

  return ({ drawn, visible, view, loading = false }) => {
    const changed = new Set<string>();
    const next = new Map<string, BoardObject>();
    for (const object of drawn) {
      next.set(object.id, object);
      if (known.get(object.id) !== object) changed.add(object.id);
    }
    known = next;

    const viewChanged = loading || view !== lastView;
    lastView = view;

    // A new view redraws every layer: everything settles then, changed or not. So does
    // whatever arrives while the doc loads.
    let candidate = new Set<string>();
    if (!viewChanged) {
      for (const id of seeds) if (next.has(id)) candidate.add(id);
      for (const id of changed) candidate.add(id);
    }
    let split = splitLayers(visible, candidate);

    if (!viewChanged && (!sameItems(split.settled, lastSettled) || weightOf(split.live) > budget)) {
      // Fold: the live layer's objects join the settled one, but for the latest change.
      candidate = changed;
      split = splitLayers(visible, candidate);
    }
    if (weightOf(split.live) > budget) {
      candidate = new Set();
      split = splitLayers(visible, candidate);
    }
    seeds = candidate;
    if (!sameItems(split.settled, lastSettled)) lastSettled = split.settled;
    return { settled: lastSettled, live: stableLive(split.live) };
  };
}
