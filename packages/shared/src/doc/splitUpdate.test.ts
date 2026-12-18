import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MAX_MESSAGE_BYTES, MAX_OBJECTS, MAX_STROKE_POINTS, MAX_TEXT_LENGTH } from './limits';
import { createObject, deleteObjects, duplicateObjects, updateObject } from './objects';
import { getObjectsMap, getObjectsSorted, getObjectText, META_KEY } from './read';
import type { NewBoardObject } from './schema';
import {
  MAX_UPDATE_PIECE_BYTES,
  splitDocUpdate,
  splitStateAsUpdate,
  UPDATE_PIECE_BYTES,
} from './splitUpdate';
import { addNotes, exchange, newObjects } from './testFixtures';
import { applyValidatedUpdate } from './validateUpdate';

/**
 * Large changes are sent in pieces (ADR-011, #147). Every piece must apply on its own
 * to the board the gateway has, leave it valid, and all of them together must give
 * the same board as the whole change.
 */

/** A 2,000-point pen stroke, as the pen tool commits one, with pressure if given. */
function penStroke(seed: number, pressure?: number[]): NewBoardObject {
  const points = Array.from({ length: MAX_STROKE_POINTS * 2 }, (_, i) => seed + i * 0.37);
  return pressure ? { ...newObjects.stroke, points, pressure } : { ...newObjects.stroke, points };
}

/** A copy of `doc`, with a client id of its own: the gateway's doc, or another tab. */
function copyOf(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

/**
 * Applies each piece to `server` the way the gateway does, failing on the first one
 * that it would refuse or that leaves it waiting for something.
 */
function applyAll(server: Y.Doc, pieces: Uint8Array[]): void {
  pieces.forEach((piece, i) => {
    const stateBytes = Y.encodeStateAsUpdate(server).byteLength;
    const result = applyValidatedUpdate(server, piece, { stateBytes });
    expect({ piece: i, of: pieces.length, result }).toEqual({
      piece: i,
      of: pieces.length,
      result: { ok: true },
    });
  });
}

/** The board as participants see it, plus which items exist and which are deleted. */
function expectSame(server: Y.Doc, client: Y.Doc): void {
  expect(getObjectsSorted(server)).toEqual(getObjectsSorted(client));
  expect(server.getMap(META_KEY).toJSON()).toEqual(client.getMap(META_KEY).toJSON());
  expect(Y.decodeStateVector(Y.encodeStateVector(server))).toEqual(
    Y.decodeStateVector(Y.encodeStateVector(client)),
  );
  expect(
    Y.equalDeleteSets(
      Y.createDeleteSetFromStructStore(server.store),
      Y.createDeleteSetFromStructStore(client.store),
    ),
  ).toBe(true);
}

const sticky = (text: string, x = 0): NewBoardObject => ({ ...newObjects.sticky, text, x });

describe('splitStateAsUpdate', () => {
  it('sends 40 offline strokes of 2,000 points (about 1.4 MB) in pieces under 1 MB', () => {
    const server = new Y.Doc();
    const client = copyOf(server);
    for (let i = 0; i < 40; i++) createObject(client, penStroke(i));
    const whole = Y.encodeStateAsUpdate(client, Y.encodeStateVector(server));
    expect(whole.byteLength).toBeGreaterThan(MAX_MESSAGE_BYTES);

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server));

    expect(pieces.length).toBeGreaterThanOrEqual(2);
    for (const piece of pieces)
      expect(piece.byteLength).toBeLessThanOrEqual(MAX_UPDATE_PIECE_BYTES);
    applyAll(server, pieces);
    expectSame(server, client);
    expect(getObjectsMap(server).size).toBe(40);
  });

  it('never cuts inside an object’s creation, however small the pieces', () => {
    const server = new Y.Doc();
    const client = copyOf(server);
    for (let i = 0; i < 12; i++) createObject(client, i % 2 ? sticky(`note ${i}`) : penStroke(i));
    createObject(client, newObjects.arrow);
    createObject(client, newObjects.rect);

    // Every cut that is allowed is taken.
    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), { pieceBytes: 1 });

    expect(pieces.length).toBeGreaterThanOrEqual(14);
    applyAll(server, pieces);
    expectSame(server, client);
  });

  it('keeps every intermediate board valid through edits, moves, typing and deletions', () => {
    const server = new Y.Doc();
    const kept = createObject(server, sticky('kept'));
    const moved = createObject(server, sticky('moved'));
    const typed = createObject(server, sticky('typed'));
    const removed = createObject(server, newObjects.rect);
    const client = copyOf(server);

    const fresh = Array.from({ length: 6 }, (_, i) => createObject(client, sticky(`n${i}`, i)));
    updateObject(client, moved, { x: 300, y: 40 });
    getObjectText(client, typed)?.insert(5, ' and typed again');
    getObjectText(client, typed)?.delete(0, 3);
    deleteObjects(client, [removed, fresh[1] ?? '']);
    updateObject(client, fresh[2] ?? '', { color: 'sage' });
    updateObject(client, fresh[2] ?? '', { x: 99 });
    duplicateObjects(client, [kept, fresh[3] ?? '']);
    client.getMap(META_KEY).set('title', 'Offline');

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), { pieceBytes: 1 });

    expect(pieces.length).toBeGreaterThan(5);
    applyAll(server, pieces);
    expectSame(server, client);
  });

  it('sends a replaced value’s deletion with the value that replaced it', () => {
    // The gateway already has the note; its new color goes out in a later piece, so
    // deleting the old color in the first piece would leave the note without one.
    const server = new Y.Doc();
    const note = createObject(server, sticky('recolored'));
    const client = copyOf(server);
    for (let i = 0; i < 4; i++) createObject(client, penStroke(i));
    updateObject(client, note, { color: 'sage' });

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), {
      pieceBytes: 50_000,
    });

    expect(pieces.length).toBeGreaterThanOrEqual(3);
    applyAll(server, pieces);
    expectSame(server, client);
  });

  it('sends deletions in the first piece that can hold them, so text never grows past its limit', () => {
    const server = new Y.Doc();
    const note = createObject(server, sticky('a'.repeat(MAX_TEXT_LENGTH - 10)));
    const client = copyOf(server);
    for (let i = 0; i < 2; i++) createObject(client, penStroke(i));
    const text = getObjectText(client, note);
    text?.delete(0, 5_000);
    text?.insert(0, 'b'.repeat(5_000));
    for (let i = 2; i < 5; i++) createObject(client, penStroke(i));

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), {
      pieceBytes: 20_000,
    });

    expect(pieces.length).toBeGreaterThanOrEqual(5);
    applyAll(server, pieces);
    expectSame(server, client);
  });

  it('never has more objects mid-way than at the end', () => {
    const server = new Y.Doc();
    const ids = addNotes(server, new Array<number>(MAX_OBJECTS).fill(0));
    const client = copyOf(server);
    deleteObjects(client, ids.slice(0, 5));
    for (let i = 0; i < 5; i++) createObject(client, penStroke(i));

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), {
      pieceBytes: 30_000,
    });

    expect(pieces.length).toBeGreaterThanOrEqual(3);
    applyAll(server, pieces);
    expectSame(server, client);
    expect(getObjectsMap(server).size).toBe(MAX_OBJECTS);
  });

  it('orders offline work from several page loads (client ids) by what builds on what', () => {
    const server = new Y.Doc();
    const shared = createObject(server, sticky('shared'));
    const first = copyOf(server);
    const notes = Array.from({ length: 5 }, (_, i) => createObject(first, sticky(`first ${i}`)));
    createObject(first, penStroke(1));
    // A reload: a new client id, starting from the cached doc.
    const second = copyOf(first);
    updateObject(second, notes[0] ?? '', { x: 500 });
    updateObject(second, shared, { color: 'sage' });
    deleteObjects(second, [notes[1] ?? '']);
    getObjectText(second, notes[2] ?? '')?.insert(0, 'edited ');
    createObject(second, penStroke(2));
    expect(Y.decodeStateVector(Y.encodeStateVector(second)).size).toBe(3);

    const pieces = splitStateAsUpdate(second, Y.encodeStateVector(server), { pieceBytes: 1 });

    applyAll(server, pieces);
    expectSame(server, second);
  });

  it('splits deletions alone, when there are too many for one piece', () => {
    const server = new Y.Doc();
    const [note = ''] = addNotes(server, [MAX_TEXT_LENGTH]);
    const client = copyOf(server);
    client.transact(() => {
      const text = getObjectText(client, note);
      for (let i = MAX_TEXT_LENGTH - 2; i >= 0; i -= 2) text?.delete(i, 1);
    });

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), {
      maxBytes: 4_096,
    });

    expect(pieces.length).toBeGreaterThan(5);
    for (const piece of pieces) expect(piece.byteLength).toBeLessThanOrEqual(4_096);
    applyAll(server, pieces);
    expectSame(server, client);
  });

  it('cuts inside a creation only past the maximum, and goes over it only for one struct', () => {
    const server = new Y.Doc();
    const client = copyOf(server);
    createObject(client, sticky('x'.repeat(2_000)));
    createObject(client, penStroke(3));

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), {
      pieceBytes: 1,
      maxBytes: 1_000,
    });

    for (const piece of pieces) {
      if (piece.byteLength > 1_000) expect(Y.decodeUpdate(piece).structs).toHaveLength(1);
    }
    expect(pieces.some((piece) => piece.byteLength > 1_000)).toBe(true);
    const doc = new Y.Doc();
    for (const piece of pieces) Y.applyUpdate(doc, piece);
    expectSame(doc, client);
  });

  it('sends only what the receiver lacks, so an interrupted transfer resumes', () => {
    const server = new Y.Doc();
    const client = copyOf(server);
    for (let i = 0; i < 40; i++) createObject(client, penStroke(i));
    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server));
    applyAll(server, pieces.slice(0, 1));

    const rest = splitStateAsUpdate(client, Y.encodeStateVector(server));

    expect(rest.length).toBe(pieces.length - 1);
    applyAll(server, rest);
    expectSame(server, client);
  });
});

describe('splitDocUpdate', () => {
  it('splits one transaction of about 1.1 MB (110 full notes) into valid pieces', () => {
    const server = new Y.Doc();
    const client = copyOf(server);
    let update: Uint8Array = new Uint8Array();
    client.on('update', (u: Uint8Array) => {
      update = u;
    });
    addNotes(client, new Array<number>(110).fill(MAX_TEXT_LENGTH));
    expect(update.byteLength).toBeGreaterThan(MAX_MESSAGE_BYTES);

    const pieces = splitDocUpdate(client, update);

    expect(pieces.length).toBeGreaterThanOrEqual(3);
    for (const piece of pieces)
      expect(piece.byteLength).toBeLessThanOrEqual(MAX_UPDATE_PIECE_BYTES);
    applyAll(server, pieces);
    expectSame(server, client);
  });

  it('splits only the transaction’s own change, deletions included', () => {
    const server = new Y.Doc();
    const ids = addNotes(server, [10, 10, 10, MAX_TEXT_LENGTH]);
    const client = copyOf(server);
    const updates: Uint8Array[] = [];
    client.on('update', (u: Uint8Array) => updates.push(u));
    client.transact(() => {
      deleteObjects(client, ids.slice(0, 2));
      updateObject(client, ids[2] ?? '', { color: 'sage' });
      for (let i = 0; i < 20; i++) createObject(client, sticky(`dup ${i}`));
    });
    const [update] = updates;
    if (!update) throw new Error('no update');

    const pieces = splitDocUpdate(client, update, { pieceBytes: 1 });

    expect(pieces.length).toBeGreaterThan(5);
    // Not the rest of the doc: the full note the gateway has stays out.
    const total = pieces.reduce((sum, piece) => sum + piece.byteLength, 0);
    expect(total).toBeLessThan(update.byteLength + MAX_TEXT_LENGTH / 2);
    applyAll(server, pieces);
    expectSame(server, client);
  });
});

describe('every change the helpers can make fits in pieces', () => {
  it('the largest valid objects are far below the piece size', () => {
    const doc = new Y.Doc();
    const sizeOf = (object: NewBoardObject) => {
      const before = Y.encodeStateVector(doc);
      createObject(doc, object);
      return Y.encodeStateAsUpdate(doc, before).byteLength;
    };
    const widest = '中'.repeat(MAX_TEXT_LENGTH);
    const pressure = Array.from({ length: MAX_STROKE_POINTS }, (_, i) => (i % 97) / 97 + 0.0001);
    const sizes = [
      sizeOf({ ...newObjects.sticky, text: widest }),
      sizeOf({ ...newObjects.rect, text: widest }),
      sizeOf(penStroke(0.123456789, pressure)),
    ];
    for (const size of sizes) expect(size).toBeLessThan(UPDATE_PIECE_BYTES / 4);
    expect(UPDATE_PIECE_BYTES).toBeLessThan(MAX_UPDATE_PIECE_BYTES);
    expect(MAX_UPDATE_PIECE_BYTES).toBeLessThan(MAX_MESSAGE_BYTES);
  });

  it('copies of a doc exchange to the same board after a split', () => {
    const a = new Y.Doc();
    const b = copyOf(a);
    for (let i = 0; i < 3; i++) createObject(a, sticky(`a${i}`));
    for (let i = 0; i < 3; i++) createObject(b, sticky(`b${i}`));
    const pieces = splitStateAsUpdate(a, Y.encodeStateVector(b), { pieceBytes: 1 });
    applyAll(b, pieces);
    exchange(a, b);
    expectSame(a, b);
  });
});
