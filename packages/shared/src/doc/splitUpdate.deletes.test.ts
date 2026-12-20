import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { concurrentHistory, seededRandom } from './concurrentHistory';
import { deleteObjects, updateObject } from './objects';
import { getObjectsSorted, META_KEY } from './read';
import { copyOf, expectSplitsApply } from './splitTesting';
import { splitDocUpdate, splitStateAsUpdate } from './splitUpdate';
import { addNotes, docOfClient } from './testFixtures';

/**
 * Deletions never run ahead of what they delete (#240): each piece's deletions are of
 * structs the receiver had, or that this piece or an earlier one brings, so after each
 * piece nothing waits, in either direction (a client's offline work to the gateway, or
 * the gateway's step 2, catch-up and reload to a client).
 */

/**
 * Applies `pieces` to `receiver` one by one, checking before each that every deletion
 * in it is of clocks the receiver has once the piece's own structs are in, and after
 * each that no struct or deletion is pending.
 */
function applyCheckingEachPiece(receiver: Y.Doc, pieces: Uint8Array[]): void {
  const arrived = Y.decodeStateVector(Y.encodeStateVector(receiver));
  pieces.forEach((piece, i) => {
    const { structs, ds } = Y.decodeUpdate(piece);
    for (const struct of structs) {
      const end = struct.id.clock + struct.length;
      arrived.set(struct.id.client, Math.max(arrived.get(struct.id.client) ?? 0, end));
    }
    const ahead = [...ds.clients].flatMap(([client, ranges]) =>
      ranges
        .filter(({ clock, len }) => clock + len > (arrived.get(client) ?? 0))
        .map(({ clock, len }) => ({ client, clock, len, has: arrived.get(client) ?? 0 })),
    );
    expect({ piece: i, of: pieces.length, ahead }).toEqual({
      piece: i,
      of: pieces.length,
      ahead: [],
    });
    Y.applyUpdate(receiver, piece, 'gateway');
    expect({
      piece: i,
      structs: receiver.store.pendingStructs,
      ds: receiver.store.pendingDs,
    }).toEqual({ piece: i, structs: null, ds: null });
  });
}

/** What the board looks like, for comparing two docs. */
const board = (doc: Y.Doc) => ({
  objects: getObjectsSorted(doc),
  meta: doc.getMap(META_KEY).toJSON(),
  sv: Y.decodeStateVector(Y.encodeStateVector(doc)),
});

/** `a` with `b` merged in. */
function union(a: Y.Doc, b: Y.Doc): Y.Doc {
  const doc = copyOf(a);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(b));
  return doc;
}

/**
 * Splits what `sender` has that `receiver` lacks both ways (a step 2 against the
 * receiver's state vector, and the update a live copy of the receiver emits when it
 * takes it in), and applies each to a copy of the receiver, piece by piece.
 */
function expectBothWays(sender: Y.Doc, receiver: Y.Doc, pieceBytes: number): number {
  const expected = union(receiver, sender);

  const stepTwo = splitStateAsUpdate(sender, Y.encodeStateVector(receiver), { pieceBytes });
  const viaStepTwo = copyOf(receiver);
  applyCheckingEachPiece(viaStepTwo, stepTwo);
  expect(board(viaStepTwo)).toEqual(board(expected));

  const live = copyOf(receiver, 7);
  let update: Uint8Array | null = null;
  live.on('update', (u: Uint8Array) => {
    update = u;
  });
  Y.applyUpdate(live, Y.encodeStateAsUpdate(sender, Y.encodeStateVector(receiver)), 'cache');
  // Nothing new to the receiver (the diff only repeats deletions it has), so the live
  // doc emits no update to split.
  if (!update) return stepTwo.length;
  const pieces = splitDocUpdate(live, update, { pieceBytes });
  const viaUpdate = copyOf(receiver);
  applyCheckingEachPiece(viaUpdate, pieces);
  expect(board(viaUpdate)).toEqual(board(expected));
  return stepTwo.length;
}

/**
 * A writer (client 11) moves a note `before` times; the receiver takes that in; the
 * writer moves it `after` more times and deletes it, so its moves become one garbage-
 * collected struct that the receiver's state vector cuts in two. A second writer
 * (client 12, whose structs go first) adds a note, so the rest of the struct comes in a
 * later piece than the first.
 */
function cutStruct(before: number, after: number) {
  const server = docOfClient(1);
  const [note = ''] = addNotes(server, [5]);
  const receiver = copyOf(server, 99);
  const writer = copyOf(server, 11);
  for (let n = 0; n < before; n++) updateObject(writer, note, { x: 10 + n });
  Y.applyUpdate(receiver, Y.encodeStateAsUpdate(writer, Y.encodeStateVector(receiver)));
  for (let n = 0; n < after; n++) updateObject(writer, note, { x: 100 + n });
  deleteObjects(writer, [note]);
  const other = copyOf(server, 12);
  addNotes(other, [3]);
  Y.applyUpdate(server, Y.encodeStateAsUpdate(writer));
  Y.applyUpdate(server, Y.encodeStateAsUpdate(other));
  return { server, receiver };
}

/**
 * Whether `receiver`'s state vector falls inside a deleted struct of `sender`: it has
 * the start of the struct, and gets the rest and the deletion of all of it.
 */
function cutsDeletedStruct(sender: Y.Doc, receiver: Y.Doc): boolean {
  const has = Y.decodeStateVector(Y.encodeStateVector(receiver));
  return [...sender.store.clients].some(([client, structs]) =>
    structs.some((struct) => {
      const at = has.get(client) ?? 0;
      return struct.deleted && struct.id.clock < at && at < struct.id.clock + struct.length;
    }),
  );
}

describe('deletions in pieces (#240)', () => {
  it('the receiver holding the start of a garbage-collected struct gets its deletion with the rest', () => {
    const { server, receiver } = cutStruct(2, 2);
    expect(cutsDeletedStruct(server, receiver)).toBe(true);

    expect(expectBothWays(server, receiver, 1)).toBeGreaterThan(1);
  });

  // Prefixes of 2 to 5 moves of the struct the receiver may hold (after one, Yjs keeps
  // that move a struct of its own, so the state vector cuts nothing), 1 to 4 moves of
  // the rest, and piece sizes from one struct per piece to all in one, so cuts land
  // everywhere.
  const table = [2, 3, 4, 5].flatMap((before) =>
    [1, 2, 3, 4].map((after) => [before, after] as const),
  );
  it.each(table)('holding %i of the moves, %i more after: every piece size', (before, after) => {
    const { server, receiver } = cutStruct(before, after);
    expect(cutsDeletedStruct(server, receiver)).toBe(true);
    const total = Y.encodeStateAsUpdate(server, Y.encodeStateVector(receiver)).byteLength;
    for (let pieceBytes = 1; pieceBytes <= total + 10; pieceBytes += 7) {
      expectBothWays(server, receiver, pieceBytes);
    }
  });

  // Concurrent histories: 1–3 writers fork from the server and edit the same notes
  // (props replaced 1..4 times in a row, text inserted and deleted, deletes, creates,
  // exchanges), while the receiver edits them too and now and then takes in a writer's
  // state midway, so it holds prefixes of histories the writers go on from and isn't a
  // prefix of the server. Both directions, in pieces of 1 to 300 bytes.
  const SEEDS = 200;
  const history = (seed: number) => {
    const rand = seededRandom(20_000 + seed);
    return { rand, ...concurrentHistory(rand, 20, { midSync: 0.1 }) };
  };

  it('the receiver holds part of a deleted struct in some of the seeds', () => {
    const seeds = Array.from({ length: SEEDS }, (_, seed) => history(seed));
    const cut = seeds.filter(({ server, client }) => cutsDeletedStruct(server, client));
    expect(cut.length).toBeGreaterThanOrEqual(5);
  });

  it.each(Array.from({ length: SEEDS }, (_, seed) => seed))(
    'concurrent seed %i: no piece leaves a deletion or a struct waiting, either way',
    (seed) => {
      const { rand, server, client } = history(seed);
      const pieceBytes = 1 + Math.floor(rand() * 300);

      expectBothWays(server, client, pieceBytes);
      // The client's offline work to the gateway, through `applyValidatedUpdate`.
      expectSplitsApply(server, client, { pieceBytes });
    },
  );
});
