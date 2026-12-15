import * as Y from 'yjs';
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
