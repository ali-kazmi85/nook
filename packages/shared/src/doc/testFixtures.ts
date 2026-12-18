import { generateNKeysBetween } from 'fractional-indexing';
import { nanoid } from 'nanoid';
import * as Y from 'yjs';
import { MAX_TEXT_LENGTH } from './limits';
import { getObjectsMap, type ObjectMap } from './read';
import type { BoardObjectType, NewBoardObject } from './schema';

/** A valid new object of every type, for tests. */
export const newObjects = {
  sticky: {
    type: 'sticky',
    x: 10,
    y: 20,
    w: 200,
    h: 200,
    rotation: 1.5,
    text: 'Skip the sign-up.',
    color: 'butter',
    fontSize: 16,
  },
  text: {
    type: 'text',
    x: 0,
    y: 0,
    w: 300,
    h: 40,
    rotation: 0,
    text: 'Onboarding flow, v2',
    color: 'ink',
    fontSize: 34,
  },
  rect: {
    type: 'rect',
    x: 870,
    y: 270,
    w: 210,
    h: 76,
    rotation: 0,
    text: 'Landing',
    color: 'ink',
    dashed: false,
  },
  ellipse: {
    type: 'ellipse',
    x: 1220,
    y: 270,
    w: 220,
    h: 90,
    rotation: 0,
    text: '',
    color: 'clay',
    dashed: false,
  },
  line: {
    type: 'line',
    x: 0,
    y: 0,
    rotation: 0,
    points: [0, 0, 100, 50],
    color: 'ink',
    dashed: false,
  },
  arrow: {
    type: 'arrow',
    x: 1080,
    y: 314,
    rotation: 0,
    points: [0, 0, 130, 0],
    color: 'ink',
    dashed: true,
    startArrowhead: false,
    endArrowhead: true,
  },
  stroke: {
    type: 'stroke',
    x: 5,
    y: 5,
    rotation: 0,
    points: [0, 0, 1, 2, 3, 5],
    color: 'clay',
    width: 3,
  },
} satisfies { [T in BoardObjectType]: Extract<NewBoardObject, { type: T }> };

/** Sends each doc the updates it is missing from the other. */
export function exchange(a: Y.Doc, b: Y.Doc): void {
  const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(b, toB, 'remote');
  Y.applyUpdate(a, toA, 'remote');
}

/** An empty doc with a fixed client id, so encoded sizes don't vary between runs. */
export function docOfClient(clientId: number): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  return doc;
}

/**
 * Adds one sticky note per entry of `lengths`, holding that many characters of text,
 * in one transaction. Writes the maps directly (z keys made in one go), so filling a
 * board to the snapshot limit takes thousands of notes without quadratic cost.
 */
export function addNotes(doc: Y.Doc, lengths: readonly number[]): string[] {
  const objects = getObjectsMap(doc);
  let top: string | null = null;
  objects.forEach((map) => {
    const z = map.get('z');
    if (typeof z === 'string' && (top === null || z > top)) top = z;
  });
  const keys = generateNKeysBetween(top, null, lengths.length);
  const ids = lengths.map(() => nanoid());
  doc.transact(() => {
    lengths.forEach((length, i) => {
      const map: ObjectMap = new Y.Map();
      for (const [key, value] of Object.entries({ ...newObjects.sticky, z: keys[i] })) {
        map.set(key, key === 'text' ? new Y.Text('x'.repeat(length)) : value);
      }
      objects.set(ids[i] ?? '', map);
    });
  });
  return ids;
}

/**
 * Text lengths for sticky notes (each at most `MAX_TEXT_LENGTH`) whose byte size, as
 * `size` measures it, is exactly `target`. `size` is called a few times, so it may be
 * as costly as encoding a whole board. It must be deterministic: build its docs with
 * {@link docOfClient}, since a random client id changes the encoded size.
 */
export function lengthsForSize(target: number, size: (lengths: number[]) => number): number[] {
  const empty = size([]);
  const perNote = size([MAX_TEXT_LENGTH]) - empty;
  const full: number[] = new Array<number>(Math.floor((target - empty) / perNote)).fill(
    MAX_TEXT_LENGTH,
  );
  for (;;) {
    let rest = target - size([...full, 0]);
    if (rest < 0) {
      full.pop();
      continue;
    }
    if (rest > MAX_TEXT_LENGTH) {
      full.push(MAX_TEXT_LENGTH);
      continue;
    }
    // Lengths are varints and may cost one byte more or less than estimated.
    for (let attempt = 0; attempt < 4; attempt++) {
      const off = size([...full, rest]) - target;
      if (off === 0) return [...full, rest];
      rest -= off;
    }
    throw new Error(`no note lengths add up to ${target} bytes`);
  }
}
