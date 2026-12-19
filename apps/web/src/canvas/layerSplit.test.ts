import type { BoardObject } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { cachedObjectBounds, intersects } from './bounds';
import type { Bounds } from './camera';
import {
  createLayerSplitter,
  LIVE_BUDGET,
  PAINT_MARGIN,
  objectWeight,
  splitLayers,
  type LayerSplit,
} from './layerSplit';

function note(id: string, z: string, x: number, y: number, size = 100): BoardObject {
  return {
    id,
    z,
    type: 'sticky',
    x,
    y,
    w: size,
    h: size,
    rotation: 0,
    text: '',
    color: 'butter',
    fontSize: 16,
  };
}

/** A stroke of `points` points, going right from (x, y). */
function stroke(id: string, z: string, x: number, y: number, points = 10): BoardObject {
  return {
    id,
    z,
    type: 'stroke',
    x,
    y,
    rotation: 0,
    points: Array.from({ length: points * 2 }, (_, i) => (i % 2 ? 0 : i)),
    color: 'ink',
    width: 3,
  };
}

/** A short arrow from (x, y): four coordinates. */
function arrow(id: string, z: string, x: number, y: number): BoardObject {
  return {
    id,
    z,
    type: 'arrow',
    x,
    y,
    rotation: 0,
    points: [0, 0, 20, 10],
    color: 'ink',
    dashed: false,
    startArrowhead: false,
    endArrowhead: true,
  };
}

const ids = (objects: readonly BoardObject[]) => objects.map((object) => object.id);
const moved = (object: BoardObject, dx: number): BoardObject => ({ ...object, x: object.x + dx });

describe('splitLayers', () => {
  const back = note('back', 'a0', 0, 0);
  const seed = note('seed', 'a1', 50, 50);
  const front = note('front', 'a2', 120, 120);
  const away = note('away', 'a3', 1000, 1000);
  const board = [back, seed, front, away];

  it('puts the seeds live, with what overlaps them from in front, and leaves the rest', () => {
    expect(splitLayers(board, new Set(['seed']))).toEqual({
      settled: [back, away],
      live: [seed, front],
    });
  });

  it('follows overlaps forward: an object over a live non-seed goes live too', () => {
    const further = note('further', 'a4', 200, 200);
    const split = splitLayers([...board, further], new Set(['seed']));
    expect(ids(split.live)).toEqual(['seed', 'front', 'further']);
  });

  it('counts a note shadow as overlap: an object just past its edge stays in front', () => {
    const near = note('near', 'a4', 160, 50);
    expect(ids(splitLayers([seed, near], new Set(['seed'])).live)).toEqual(['seed', 'near']);
    const far = note('far', 'a4', 180, 50);
    expect(ids(splitLayers([seed, far], new Set(['seed'])).live)).toEqual(['seed']);
  });

  it('settles everything without seeds', () => {
    expect(splitLayers(board, new Set())).toEqual({ settled: board, live: [] });
  });
});

describe('objectWeight', () => {
  it('weighs strokes, lines and arrows by their points, and other objects alike', () => {
    expect(objectWeight(stroke('s', 'a0', 0, 0, 2_000))).toBe(2_000);
    expect(objectWeight(note('n', 'a0', 0, 0))).toBe(objectWeight(note('m', 'a1', 9, 9, 400)));
  });

  it('weighs a short stroke or an arrow no less than a note', () => {
    const floor = objectWeight(note('n', 'a0', 0, 0));
    expect(objectWeight(stroke('s', 'a0', 0, 0, 2))).toBe(floor);
    expect(objectWeight(arrow('a', 'a0', 0, 0))).toBe(floor);
  });
});

/** mulberry32: seeded, so a failing seed replays. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomObject(rng: () => number, id: string, z: string): BoardObject {
  const x = Math.floor(rng() * 1200) - 200;
  const y = Math.floor(rng() * 900) - 200;
  const kind = rng();
  if (kind < 0.4) return stroke(id, z, x, y, 2 + Math.floor(rng() * 3_000));
  if (kind < 0.8) return { ...note(id, z, x, y, 40 + rng() * 300), rotation: rng() * 360 - 180 };
  return {
    id,
    z,
    type: 'arrow',
    x,
    y,
    rotation: 0,
    points: [0, 0, rng() * 400 - 200, rng() * 400 - 200],
    color: 'ink',
    dashed: false,
    startArrowhead: false,
    endArrowhead: true,
  };
}

/** z keys that sort as numbers do, up to 99,999 objects. */
const zKey = (n: number) => `a${String(n).padStart(5, '0')}`;

/**
 * The drawing-order invariant: drawing `settled`, then `live` over it, puts no object over
 * an overlapping one that is in front of it. Also checks the split is a partition of
 * `visible` that keeps each side back to front.
 */
function expectDrawOrderKept(visible: readonly BoardObject[], split: LayerSplit): void {
  expect([...split.settled, ...split.live].sort((a, b) => (a.z < b.z ? -1 : 1))).toEqual(visible);
  const rank = new Map(visible.map((object, index) => [object.id, index]));
  const order = (list: readonly BoardObject[]) => list.map((o) => rank.get(o.id) ?? -1);
  expect(order(split.settled)).toEqual([...order(split.settled)].sort((a, b) => a - b));
  expect(order(split.live)).toEqual([...order(split.live)].sort((a, b) => a - b));
  const grown = (b: Bounds): Bounds => ({
    minX: b.minX - PAINT_MARGIN,
    minY: b.minY - PAINT_MARGIN,
    maxX: b.maxX + PAINT_MARGIN,
    maxY: b.maxY + PAINT_MARGIN,
  });
  for (const live of split.live) {
    const liveBounds = grown(cachedObjectBounds(live));
    for (const settled of split.settled) {
      if ((rank.get(settled.id) ?? 0) < (rank.get(live.id) ?? 0)) continue;
      expect(
        intersects(liveBounds, cachedObjectBounds(settled)),
        `${settled.id} in front of live ${live.id} but settled`,
      ).toBe(false);
    }
  }
}

const SEEDS = 150;

describe('splitLayers over generated boards', () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}: keeps the drawing order`, () => {
      const rng = random(seed);
      const board = Array.from({ length: 1 + Math.floor(rng() * 60) }, (_, i) =>
        randomObject(rng, `o${i}`, zKey(i)),
      );
      const seeds = new Set(board.filter(() => rng() < 0.15).map((object) => object.id));
      const split = splitLayers(board, seeds);
      expectDrawOrderKept(board, split);
      for (const id of seeds) expect(ids(split.live)).toContain(id);
    });
  }
});

describe('createLayerSplitter', () => {
  const view = { camera: 1 };
  const strokes = Array.from({ length: 20 }, (_, i) => stroke(`s${i}`, zKey(i), 0, i * 4, 100));

  function start(objects: BoardObject[] = strokes, budget?: number) {
    const split = createLayerSplitter(budget);
    const first = split({ drawn: objects, visible: objects, view });
    return { split, first };
  }

  it('starts with every object settled', () => {
    const { first } = start();
    expect(first).toEqual({ settled: strokes, live: [] });
  });

  it('draws a new object on top live, leaving the settled list as it was', () => {
    const { split, first } = start();
    const added = note('new', zKey(50), 0, 0);
    const objects = [...strokes, added];
    const next = split({ drawn: objects, visible: objects, view });
    expect(next.settled).toBe(first.settled);
    expect(next.live).toEqual([added]);
  });

  it('keeps the settled list while the same objects change again and again', () => {
    const { split, first } = start();
    let added = note('new', zKey(50), 0, 0);
    let objects = [...strokes, added];
    split({ drawn: objects, visible: objects, view });
    for (let step = 0; step < 5; step++) {
      added = { ...added, rotation: step + 1 };
      objects = [...strokes, added];
      const next = split({ drawn: objects, visible: objects, view });
      expect(next.settled).toBe(first.settled);
      expect(next.live).toEqual([added]);
    }
  });

  it('moves a changed settled object live once, then keeps the settled list', () => {
    const away = strokes.map((object, i) => ({ ...object, x: i * 1000 }));
    const { split } = start(away);
    let target = away[5] as BoardObject;
    const replace = () => away.map((object) => (object.id === target.id ? target : object));
    target = moved(target, 10);
    const once = split({ drawn: replace(), visible: replace(), view });
    expect(ids(once.live)).toEqual([target.id]);
    expect(once.settled).toHaveLength(away.length - 1);
    for (let step = 0; step < 3; step++) {
      target = moved(target, 10);
      const next = split({ drawn: replace(), visible: replace(), view });
      expect(next.settled).toBe(once.settled);
      expect(next.live).toEqual([target]);
    }
  });

  it('folds the live layer into the settled one when the view changes', () => {
    const { split } = start();
    const added = note('new', zKey(50), 0, 0);
    const objects = [...strokes, added];
    split({ drawn: objects, visible: objects, view });
    const panned = split({ drawn: objects, visible: objects, view: { camera: 2 } });
    expect(panned).toEqual({ settled: objects, live: [] });
  });

  it('folds when a change takes an object out of the settled layer', () => {
    const away = strokes.map((object, i) => ({ ...object, x: i * 1000 }));
    const { split } = start(away);
    const first = note('first', zKey(50), 50_000, 0);
    let objects = [...away, first];
    split({ drawn: objects, visible: objects, view });
    const target = moved(away[3] as BoardObject, 5);
    objects = [...away.map((object) => (object.id === target.id ? target : object)), first];
    const next = split({ drawn: objects, visible: objects, view });
    expect(next.live).toEqual([target]);
    expect(ids(next.settled)).toContain('first');
  });

  it('folds when a settled object is removed', () => {
    const { split } = start();
    const added = note('new', zKey(50), 5_000, 0);
    let objects = [...strokes, added];
    split({ drawn: objects, visible: objects, view });
    objects = [...strokes.slice(1), added];
    expect(split({ drawn: objects, visible: objects, view })).toEqual({
      settled: objects,
      live: [],
    });
  });

  it('keeps the settled list when a live object is removed, and forgets it', () => {
    const { split, first } = start();
    const added = note('new', zKey(50), 5_000, 0);
    split({ drawn: [...strokes, added], visible: [...strokes, added], view });
    const gone = split({ drawn: strokes, visible: strokes, view });
    expect(gone.settled).toBe(first.settled);
    expect(gone.live).toEqual([]);
    // Back under the same id, it is a new object, not a remembered one: still live.
    const back = note('new', zKey(51), 5_000, 0);
    expect(split({ drawn: [...strokes, back], visible: [...strokes, back], view }).live).toEqual([
      back,
    ]);
  });

  it('folds once the live layer outgrows the budget, keeping the latest change', () => {
    const budget = 1_000;
    const { split } = start([], budget);
    const objects: BoardObject[] = [];
    const settledSizes: number[] = [];
    for (let i = 0; i < 12; i++) {
      objects.push(stroke(`p${i}`, zKey(i), i * 1000, 0, 300));
      const next = split({ drawn: [...objects], visible: [...objects], view });
      expect(next.live.reduce((sum, o) => sum + objectWeight(o), 0)).toBeLessThanOrEqual(budget);
      expect(ids(next.live)).toContain(`p${i}`);
      settledSizes.push(next.settled.length);
    }
    // Three 300-point strokes fit; the fourth folds the three before it.
    expect(settledSizes).toEqual([0, 0, 0, 3, 3, 3, 6, 6, 6, 9, 9, 9]);
  });

  it('settles a change that alone outweighs the budget, such as a resync', () => {
    const { split } = start([], LIVE_BUDGET);
    const heavy = Array.from({ length: 11 }, (_, i) => stroke(`h${i}`, zKey(i), i * 100, 0, 2_000));
    expect(split({ drawn: heavy, visible: heavy, view })).toEqual({ settled: heavy, live: [] });
  });

  it('gives the same arrays when called again with the same input', () => {
    const { split } = start();
    const added = note('new', zKey(50), 0, 0);
    const objects = [...strokes, added];
    const once = split({ drawn: objects, visible: objects, view });
    const twice = split({ drawn: objects, visible: objects, view });
    expect(twice.settled).toBe(once.settled);
    expect(twice.live).toBe(once.live);
  });

  it('splits only what is visible, while noticing changes off screen', () => {
    const { split } = start();
    const offscreen = note('off', zKey(50), 90_000, 0);
    const objects = [...strokes, offscreen];
    const next = split({ drawn: objects, visible: strokes, view });
    expect(next.live).toEqual([]);
    expect([...next.settled]).toEqual(strokes);
  });

  it('settles everything while the doc loads, and when loading ends', () => {
    const split = createLayerSplitter();
    const loadedView = { camera: 1 };
    const few = strokes.slice(0, 3);
    expect(split({ drawn: [], visible: [], view, loading: true })).toEqual({
      settled: [],
      live: [],
    });
    // The cache, then the first sync, bring the board in: all of it settled.
    expect(split({ drawn: few, visible: few, view, loading: true })).toEqual({
      settled: few,
      live: [],
    });
    expect(split({ drawn: strokes, visible: strokes, view, loading: true }).live).toEqual([]);
    // Loading ends (a new view), in the same render as the last of it arriving.
    const loaded = [...strokes, note('last', zKey(60), 0, 0)];
    const done = split({ drawn: loaded, visible: loaded, view: loadedView });
    expect(done).toEqual({ settled: loaded, live: [] });
    const added = note('new', zKey(61), 0, 0);
    const after = split({
      drawn: [...loaded, added],
      visible: [...loaded, added],
      view: loadedView,
    });
    expect(after.live).toEqual([added]);
  });

  it('keeps the live layer to a bounded number of objects: 3,000 arrows pasted, one dragged', () => {
    const split = createLayerSplitter();
    split({ drawn: [], visible: [], view });
    const arrows = Array.from({ length: 3_000 }, (_, i) =>
      arrow(`a${i}`, zKey(i), (i % 60) * 100, Math.floor(i / 60) * 100),
    );
    // No more live objects than notes fit in the budget.
    const most = LIVE_BUDGET / objectWeight(note('n', 'a0', 0, 0));
    expect(split({ drawn: arrows, visible: arrows, view }).live.length).toBeLessThanOrEqual(most);
    let dragged = arrows[1_500] as BoardObject;
    for (let frame = 0; frame < 5; frame++) {
      dragged = moved(dragged, 3);
      const drawn = arrows.map((object) => (object.id === dragged.id ? dragged : object));
      const next = split({ drawn, visible: drawn, view });
      expect(next.live.length).toBeLessThanOrEqual(most);
      expect(ids(next.live)).toContain(dragged.id);
    }
  });

  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}: keeps the drawing order and the budget over a session`, () => {
      const rng = random(seed);
      const budget = 500 + Math.floor(rng() * 8_000);
      let next = 0;
      let objects = Array.from({ length: Math.floor(rng() * 30) }, () => {
        next++;
        return randomObject(rng, `o${next}`, zKey(next));
      });
      let currentView = {};
      let back = 0;
      const loadingSteps = Math.floor(rng() * 4);
      const split = createLayerSplitter(budget);
      for (let step = 0; step < 40; step++) {
        const op = rng();
        if (op < 0.1 && objects.length > 0) {
          // Bring to front or send to back: z changes, nothing moves.
          const index = Math.floor(rng() * objects.length);
          const changes = 1 + Math.floor(rng() * 3);
          objects = objects
            .map((object, i) => {
              if (i < index || i >= index + changes) return object;
              if (rng() < 0.5) return { ...object, z: zKey(++next) };
              back++;
              return { ...object, z: `0${String(99_999 - back).padStart(5, '0')}` };
            })
            .sort((a, b) => (a.z < b.z ? -1 : 1));
        } else if (op < 0.2 && objects.length > 0) {
          // Changed in place (a recolor, a text edit): same bounds, a new object.
          const index = Math.floor(rng() * objects.length);
          objects = objects.map((object, i) => (i === index ? { ...object } : object));
        } else if (op < 0.4) {
          next++;
          objects = [...objects, randomObject(rng, `o${next}`, zKey(next))];
        } else if (op < 0.65 && objects.length > 0) {
          const index = Math.floor(rng() * objects.length);
          const changes = 1 + Math.floor(rng() * 3);
          objects = objects.map((object, i) =>
            i >= index && i < index + changes ? moved(object, rng() * 200 - 100) : object,
          );
        } else if (op < 0.8 && objects.length > 0) {
          const index = Math.floor(rng() * objects.length);
          objects = objects.filter((_, i) => i !== index);
        } else if (op < 0.9) {
          currentView = {};
        }
        const visible = objects.filter(() => rng() < 0.9);
        const loading = step < loadingSteps;
        const result = split({ drawn: objects, visible, view: currentView, loading });
        expectDrawOrderKept(visible, result);
        if (loading) expect(result.live).toEqual([]);
        const weight = result.live.reduce((sum, o) => sum + objectWeight(o), 0);
        expect(weight).toBeLessThanOrEqual(budget);
      }
    });
  }
});
