import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MAX_PRESENCE_STATE_BYTES } from '../presence';
import { MAX_MESSAGE_BYTES, MAX_OBJECTS, MAX_SNAPSHOT_BYTES, MAX_STROKE_POINTS } from './limits';
import { createObject } from './objects';
import type { NewBoardObject } from './schema';
import { newObjects } from './testFixtures';
import { applyValidatedUpdate } from './validateUpdate';

/** Rounded to hundredths, like the pen tool stores strokes. */
const hundredths = (value: number) => Math.round(value * 100) / 100;

/** A long pen stroke at the most points a stroke keeps, with pen pressure. */
function longStroke(seed: number): NewBoardObject {
  const points: number[] = [];
  const pressure: number[] = [];
  for (let i = 0; i < MAX_STROKE_POINTS; i++) {
    points.push(hundredths(i * 3.17 + seed), hundredths(Math.sin(i / 9 + seed) * 240.33));
    pressure.push(hundredths(0.3 + ((i * 7 + seed) % 60) / 100));
  }
  return { ...newObjects.stroke, points, pressure };
}

/**
 * An ordinary busy board (#24): hundreds of notes and shapes with text, plus a hundred
 * long pen strokes, each created by its own update the way the canvas does it. Every
 * update passes the gateway's checks, and the board keeps clear headroom under each
 * ADR-007 limit, so the limits never get in the way of normal use.
 */
describe('an ordinary board stays well inside the limits', () => {
  it('fits hundreds of objects and long strokes with room to spare', () => {
    const client = new Y.Doc();
    const live = new Y.Doc();
    let largestUpdate = 0;
    // An upper bound on the board's size, kept the way the gateway's room keeps it (the
    // sum of the updates), so validating each update doesn't re-encode the whole board.
    let stateBytes = 0;
    client.on('update', (update: Uint8Array) => {
      largestUpdate = Math.max(largestUpdate, update.byteLength);
      expect(applyValidatedUpdate(live, update, { stateBytes })).toEqual({ ok: true });
      stateBytes += update.byteLength;
    });
    const ids: string[] = [];
    for (let i = 0; i < 300; i++) {
      const text = `Idea ${i}: ${'a few words about it '.repeat(10)}`;
      ids.push(createObject(client, { ...newObjects.sticky, x: i * 10, text }));
    }
    for (let i = 0; i < 100; i++) {
      ids.push(createObject(client, { ...newObjects.rect, x: i * 10, text: `Step ${i}` }));
      ids.push(createObject(client, longStroke(i)));
    }

    const boardBytes = Y.encodeStateAsUpdate(live).byteLength;
    expect(ids.length).toBe(500);
    expect(ids.length).toBeLessThanOrEqual(MAX_OBJECTS / 10);
    expect(largestUpdate).toBeLessThan(MAX_MESSAGE_BYTES / 10);
    expect(boardBytes).toBeLessThan(MAX_SNAPSHOT_BYTES / 2);
    // Presence with every object selected stays under its cap too.
    const selection = new TextEncoder().encode(JSON.stringify({ selection: ids })).byteLength;
    expect(selection).toBeLessThan(MAX_PRESENCE_STATE_BYTES / 4);
  });
});
