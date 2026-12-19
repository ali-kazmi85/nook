import {
  deleteObjects,
  editObjectText,
  getObjectsMap,
  getObjectsSorted,
  getObjectText,
  MAX_MESSAGE_BYTES,
  META_KEY,
  MAX_TEXT_LENGTH,
  MAX_UPDATE_PIECE_BYTES,
  splitStateAsUpdate,
  updateObject,
} from '@nook/shared';
import { addNotes, docOfClient, exchange, lengthsForSize } from '@nook/shared/test-fixtures';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { describe, expect, it, vi } from 'vitest';
import { messageYjsSyncStep2, messageYjsUpdate, readSyncMessage } from 'y-protocols/sync';
import * as Y from 'yjs';
import { syncStep2Frame } from './protocol';
import { syncStep2Frames } from './step2';

const splitFails = vi.hoisted(() => ({ next: false }));
vi.mock('@nook/shared', async (original) => {
  const shared = await original<typeof import('@nook/shared')>();
  return {
    ...shared,
    splitStateAsUpdate: (...args: Parameters<typeof shared.splitStateAsUpdate>) => {
      if (splitFails.next) throw new Error('splitter bug');
      return shared.splitStateAsUpdate(...args);
    },
  };
});

/** The y-protocols sync step of a gateway frame. */
function stepOf(frame: Uint8Array): number {
  const decoder = decoding.createDecoder(frame);
  decoding.readVarUint(decoder);
  return decoding.readVarUint(decoder);
}

/**
 * Feeds the frames to `doc` the way the browser's provider reads them (y-protocols'
 * `readSyncMessage`), and returns the step of each, so a test can see when the client
 * would count as synced.
 */
function receive(doc: Y.Doc, frames: Uint8Array[]): number[] {
  return frames.map((frame) => {
    const decoder = decoding.createDecoder(frame);
    decoding.readVarUint(decoder);
    return readSyncMessage(decoder, encoding.createEncoder(), doc, 'gateway');
  });
}

/** The board's notes and meta, for comparing two docs as participants see them. */
const board = (doc: Y.Doc) => ({
  objects: getObjectsSorted(doc),
  meta: doc.getMap(META_KEY).toJSON(),
  sv: Y.decodeStateVector(Y.encodeStateVector(doc)),
});

/** The room's estimate of the board's size: its encoded state. */
const sizeOf = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc).byteLength;

/** The answer to a step 1 at `stateVector`, with the board size given or measured. */
function answer(
  server: Y.Doc,
  stateVector: Uint8Array,
  { boardBytes = sizeOf(server), onSplitFail = vi.fn() } = {},
): Uint8Array[] {
  return syncStep2Frames(server, stateVector, { boardBytes, onSplitFail });
}

/** No structs or deletions waiting for something the doc lacks. */
function expectNothingPending(doc: Y.Doc) {
  expect({ structs: doc.store.pendingStructs, ds: doc.store.pendingDs }).toEqual({
    structs: null,
    ds: null,
  });
}

/** What `client` should end with: everything it had and everything `server` has. */
function union(client: Y.Doc, server: Y.Doc): Y.Doc {
  const expected = new Y.Doc();
  Y.applyUpdate(expected, Y.encodeStateAsUpdate(client));
  Y.applyUpdate(expected, Y.encodeStateAsUpdate(server));
  return expected;
}

/** Checks the answer to `client`'s step 1 brings it to `server`'s board, step 2 last. */
function expectAnswer(server: Y.Doc, client: Y.Doc) {
  const onSplitFail = vi.fn();
  const frames = answer(server, Y.encodeStateVector(client), { onSplitFail });
  const expected = union(client, server);
  const steps = receive(client, frames);
  // Synced only on the last frame: every earlier one is a plain update.
  expect(steps.at(-1)).toBe(messageYjsSyncStep2);
  expect(steps.slice(0, -1).every((step) => step === messageYjsUpdate)).toBe(true);
  for (const frame of frames) expect(frame.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
  expect(board(client)).toEqual(board(expected));
  expectNothingPending(client);
  expect(onSplitFail).not.toHaveBeenCalled();
  return frames;
}

/** A board of notes whose fresh joiner's step 2 frame is exactly `bytes`. */
function boardWithStep2Of(bytes: number): Y.Doc {
  const build = (lengths: number[]) => {
    const doc = docOfClient(1);
    addNotes(doc, lengths);
    return doc;
  };
  const size = (lengths: number[]) =>
    syncStep2Frame(Y.encodeStateAsUpdate(build(lengths))).byteLength;
  return build(lengthsForSize(bytes, size));
}

/** A small seeded PRNG (mulberry32), so failures reproduce. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Board size estimates the room may hold: exact, far too small, far too large. */
const estimates = [
  ['measured', undefined],
  ['too small', 0],
  ['too large', Number.MAX_SAFE_INTEGER],
] as const;

describe('syncStep2Frames (#152)', () => {
  it.each(estimates)(
    `sends a step 2 whose frame is exactly ${MAX_MESSAGE_BYTES} bytes as one frame, byte for byte as before (estimate %s)`,
    (_, boardBytes) => {
      const server = boardWithStep2Of(MAX_MESSAGE_BYTES);
      const empty = Y.encodeStateVector(new Y.Doc());

      const frames = answer(server, empty, { boardBytes });

      expect(frames).toEqual([syncStep2Frame(Y.encodeStateAsUpdate(server, empty))]);
      expect(frames[0]?.byteLength).toBe(MAX_MESSAGE_BYTES);
    },
  );

  it.each(estimates)(
    'sends one a byte over in pieces, updates first and the step 2 last (estimate %s)',
    (_, boardBytes) => {
      const server = boardWithStep2Of(MAX_MESSAGE_BYTES + 1);
      const client = new Y.Doc();

      const frames = answer(server, Y.encodeStateVector(client), { boardBytes });

      expect(frames.length).toBeGreaterThan(1);
      expect(stepOf(frames[0] ?? new Uint8Array())).toBe(messageYjsUpdate);
      expect(receive(client, frames).at(-1)).toBe(messageYjsSyncStep2);
      expect(board(client)).toEqual(board(server));
    },
  );

  it('cuts a 20 MB board into pieces of about 512 KiB, and answers a client up to date with one step 2', () => {
    const server = docOfClient(1);
    addNotes(server, new Array<number>(2_000).fill(MAX_TEXT_LENGTH));
    expect(sizeOf(server)).toBeGreaterThan(20_000_000);

    const frames = expectAnswer(server, new Y.Doc());

    expect(frames.length).toBeGreaterThanOrEqual(38);
    for (const frame of frames)
      expect(frame.byteLength).toBeLessThanOrEqual(MAX_UPDATE_PIECE_BYTES + 8);
    // A reconnect of a client that has it all: the room's estimate says 20 MB, the diff is tiny.
    const synced = Y.encodeStateVector(server);
    expect(answer(server, synced)).toEqual([syncStep2Frame(Y.encodeStateAsUpdate(server, synced))]);
  });

  it('answers a client that holds nothing new, or all of it, with one step 2', () => {
    const server = docOfClient(1);
    addNotes(server, [5, 6]);
    const synced = new Y.Doc();
    Y.applyUpdate(synced, Y.encodeStateAsUpdate(server));

    for (const client of [synced, new Y.Doc()]) {
      const sv = Y.encodeStateVector(client);
      for (const [, boardBytes] of estimates) {
        expect(answer(server, sv, { boardBytes })).toEqual([
          syncStep2Frame(Y.encodeStateAsUpdate(server, sv)),
        ]);
      }
    }
  });

  it.each(estimates)(
    'throws on a state vector that does not decode, as before (estimate %s)',
    (_, boardBytes) => {
      const server = boardWithStep2Of(MAX_MESSAGE_BYTES + 1);
      const onSplitFail = vi.fn();
      for (const sv of [Uint8Array.of(5), Uint8Array.of(0xff, 0xff, 0xff), Uint8Array.of(2, 1)]) {
        expect(() => answer(server, sv, { boardBytes, onSplitFail })).toThrow();
      }
      expect(onSplitFail).not.toHaveBeenCalled();
    },
  );

  it('sends the whole diff as one step 2 and reports it when the splitter throws', () => {
    const server = boardWithStep2Of(MAX_MESSAGE_BYTES + 1);
    const empty = Y.encodeStateVector(new Y.Doc());
    const onSplitFail = vi.fn();
    splitFails.next = true;
    try {
      const frames = answer(server, empty, { onSplitFail });

      expect(frames).toEqual([syncStep2Frame(Y.encodeStateAsUpdate(server, empty))]);
      expect(onSplitFail).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'splitter bug' }),
      );
    } finally {
      splitFails.next = false;
    }
  });

  // Seeded boards over one frame, made by 1–3 clients in any order, with text edits,
  // recolors and deletions, answered to clients holding none, part or all of each
  // writer's history, or content of their own the server lacks.
  it.each(Array.from({ length: 16 }, (_, seed) => seed))(
    'seed %i: any history, any client state, ends on the server board with the step 2 last',
    (seed) => {
      const rand = random(seed + 1);
      const writers = Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, i) =>
        docOfClient(10 + i),
      );
      const server = docOfClient(1);
      let third: Uint8Array | null = null;
      let total = 0;
      while (total <= MAX_MESSAGE_BYTES * 1.2) {
        const writer = writers[Math.floor(rand() * writers.length)] ?? server;
        Y.applyUpdate(writer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(writer)));
        const ids = addNotes(writer, [Math.floor(rand() * MAX_TEXT_LENGTH)]);
        const id = ids[0] ?? '';
        const op = rand();
        if (op < 0.25) editObjectText(writer, id, { index: 3, remove: 50, insert: 'edit' });
        else if (op < 0.5) {
          for (let n = 0; n < 1 + Math.floor(rand() * 4); n++)
            updateObject(writer, id, { color: n % 2 ? 'sage' : 'butter' });
        } else if (op < 0.6) deleteObjects(writer, [id]);
        const diff = Y.encodeStateAsUpdate(writer, Y.encodeStateVector(server));
        Y.applyUpdate(server, diff);
        total += diff.byteLength;
        if (!third && total > MAX_MESSAGE_BYTES * 0.4) third = Y.encodeStateAsUpdate(server);
      }
      const client = docOfClient(99);
      const known = Math.floor(rand() * 3);
      const seen = known === 1 ? third : Y.encodeStateAsUpdate(server);
      if (known > 0 && seen) Y.applyUpdate(client, seen);
      if (rand() < 0.5) addNotes(client, [20]); // offline work the server lacks

      expectAnswer(server, client);
    },
  );

  // Concurrent histories (review of #152): 1–3 writers fork from the server and edit its
  // notes at the same time (props replaced 1..4 times in a row, text inserted and
  // deleted, deletes, creates, occasional exchanges between writers), while the client
  // edits the same notes offline, so it holds content the server lacks; in some seeds it
  // also holds one writer's state. Cut into small pieces, so each seed makes many.
  it.each(Array.from({ length: 150 }, (_, seed) => seed))(
    'concurrent seed %i: small pieces bring a forked client to client ∪ server, nothing pending',
    (seed) => {
      const rand = random(1_000 + seed);
      const { server, client } = concurrentHistory(rand, 20);
      const expected = union(client, server);
      const pieces = splitStateAsUpdate(server, Y.encodeStateVector(client), {
        pieceBytes: 1 + Math.floor(rand() * 300),
      });

      // Each piece's structs apply on their own (ADR-011). A deletion may run ahead of
      // what it deletes when a concurrent value replaced it (Yjs holds it until then), so
      // deletions are checked once all pieces are in.
      for (const piece of pieces) {
        Y.applyUpdate(client, piece, 'gateway');
        expect(client.store.pendingStructs).toBeNull();
      }

      expect(board(client)).toEqual(board(expected));
      expectNothingPending(client);
    },
  );

  it.each([0, 1, 2])(
    'concurrent seed %i at full size: the frames bring a forked client to client ∪ server',
    (seed) => {
      const rand = random(5_000 + seed);
      const { server, client } = concurrentHistory(rand, 200, MAX_MESSAGE_BYTES * 1.2);
      expect(sizeOf(server)).toBeGreaterThan(MAX_MESSAGE_BYTES);

      expect(expectAnswer(server, client).length).toBeGreaterThan(1);
    },
  );
});

/** One random edit of `doc`'s notes, as a participant makes them. */
function edit(doc: Y.Doc, rand: () => number, noteLength: number) {
  const ids = [...getObjectsMap(doc).keys()];
  const id = ids[Math.floor(rand() * ids.length)];
  const op = rand();
  if (id === undefined || op < 0.2) {
    addNotes(doc, [Math.floor(rand() * noteLength)]);
  } else if (op < 0.5) {
    const prop = (['color', 'x', 'y', 'w'] as const)[Math.floor(rand() * 4)] ?? 'x';
    for (let n = 0; n < 1 + Math.floor(rand() * 4); n++) {
      const colors = ['peach', 'sky', 'sage', 'butter'] as const;
      updateObject(doc, id, {
        [prop]: prop === 'color' ? colors[(n + Math.floor(rand() * 4)) % 4] : 50 + n,
      });
    }
  } else if (op < 0.75) {
    const text = getObjectText(doc, id);
    if (text && text.length > 3 && rand() < 0.5) {
      editObjectText(doc, id, {
        index: Math.floor(rand() * (text.length - 2)),
        remove: 2,
        insert: '',
      });
    } else editObjectText(doc, id, { index: 0, remove: 0, insert: 'ab' });
  } else if (op < 0.85) deleteObjects(doc, [id]);
  else updateObject(doc, id, { x: 50 + Math.floor(rand() * 500) });
}

/**
 * A server, and a client forked from it, after writers and the client edited the same
 * notes concurrently; the server then takes in every writer, the client none of them
 * (or, in some seeds, one). With `bulk`, the server also gained that many bytes of meta
 * strings after the client forked, so the diff passes one frame.
 */
function concurrentHistory(rand: () => number, noteLength: number, bulk = 0) {
  const fork = (doc: Y.Doc, clientId: number) => {
    const copy = docOfClient(clientId);
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    return copy;
  };
  const server = docOfClient(1);
  addNotes(
    server,
    Array.from({ length: 6 }, () => Math.floor(rand() * noteLength)),
  );
  const client = fork(server, 99);
  const meta = server.getMap(META_KEY);
  for (let i = 0; i * 10_000 < bulk; i++) meta.set(`filler-${i}`, 'm'.repeat(10_000));
  const writers = Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, i) =>
    fork(server, 10 + i),
  );
  const pick = () => writers[Math.floor(rand() * writers.length)] ?? server;
  for (let step = 0; step < 30; step++) {
    const writer = pick();
    edit(writer, rand, noteLength);
    if (rand() < 0.15) exchange(writer, pick());
    if (rand() < 0.3) edit(client, rand, noteLength);
  }
  for (const writer of writers)
    Y.applyUpdate(server, Y.encodeStateAsUpdate(writer, Y.encodeStateVector(server)));
  // Not with `bulk`: a writer's state holds it, and the diff would fit one frame again.
  if (bulk === 0 && rand() < 0.3)
    Y.applyUpdate(client, Y.encodeStateAsUpdate(writers[0] ?? server));
  return { server, client };
}
