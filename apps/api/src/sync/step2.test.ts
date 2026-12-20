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
import { syncStep2Frame, updateFrame } from './protocol';
import { catchUpFrames, reloadFrames, syncStep2Frames } from './step2';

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

const sizeOf = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc).byteLength;

/** The answer to a step 1 at `stateVector`. */
const answer = (server: Y.Doc, stateVector: Uint8Array, onSplitFail = vi.fn()) =>
  syncStep2Frames(server, stateVector, onSplitFail);

/**
 * `frames` is the one step 2 sent before #152, byte for byte. Compared as a count, sizes
 * and a byte check, since a failing deep equality of megabyte arrays takes minutes to
 * report.
 */
function expectOneStep2(frames: Uint8Array[], server: Y.Doc, stateVector: Uint8Array) {
  const whole = syncStep2Frame(Y.encodeStateAsUpdate(server, stateVector));
  expect(frames.map((frame) => frame.byteLength)).toEqual([whole.byteLength]);
  expect(Buffer.from(frames[0] ?? []).equals(Buffer.from(whole))).toBe(true);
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
  const frames = answer(server, Y.encodeStateVector(client), onSplitFail);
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

/**
 * `notes` notes of `textLength` characters, each moved twice (x and y) by each of
 * `movers` other clients: runs of replaced prop values, which the splitter rewrites
 * with a copy of the current value, so its pieces add up to far more than the diff.
 */
function movedBoard(notes: number, movers: number, textLength: number): Y.Doc {
  const server = docOfClient(1);
  const ids = addNotes(server, new Array<number>(notes).fill(textLength));
  for (let m = 0; m < movers; m++) {
    const mover = docOfClient(100 + m);
    Y.applyUpdate(mover, Y.encodeStateAsUpdate(server));
    for (const id of ids) {
      updateObject(mover, id, { x: 1.5 + m, y: 2.5 + m });
      updateObject(mover, id, { x: 3.25 + m, y: 4.75 + m });
    }
    Y.applyUpdate(server, Y.encodeStateAsUpdate(mover, Y.encodeStateVector(server)));
  }
  return server;
}

/**
 * A board whose fresh joiner's step 2 frame is exactly `bytes`: notes only, or (with
 * `moved`) 2,900 short notes moved by 5 clients, padded with notes to the size.
 */
function boardWithStep2Of(bytes: number, moved = false): Y.Doc {
  const base = moved ? Y.encodeStateAsUpdate(movedBoard(2_900, 5, 20)) : null;
  const build = (lengths: number[]) => {
    // Client 2 adds the padding: a doc taking in client 1's own history would change id.
    const doc = docOfClient(base ? 2 : 1);
    if (base) Y.applyUpdate(doc, base);
    addNotes(doc, lengths);
    return doc;
  };
  const size = (lengths: number[]) =>
    syncStep2Frame(Y.encodeStateAsUpdate(build(lengths))).byteLength;
  return build(lengthsForSize(bytes, size));
}

/** Bytes of the pieces the splitter cuts the whole board into. */
const piecesBytes = (doc: Y.Doc) =>
  splitStateAsUpdate(doc, Y.encodeStateVector(new Y.Doc())).reduce(
    (sum, piece) => sum + piece.byteLength,
    0,
  );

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

const shapes = [
  ['notes', false],
  ['notes moved by 5 other clients', true],
] as const;

/**
 * These build boards of 1 to 20 MB with Yjs and encode them: about a second each alone,
 * all CPU. Several times that when other test runs share the CPU (#205), so they get
 * more than Vitest's 5 s default. Nothing in them waits on time.
 */
const BOARD_TEST_TIMEOUT_MS = 30_000;

describe('syncStep2Frames (#152)', { timeout: BOARD_TEST_TIMEOUT_MS }, () => {
  it.each(shapes)(
    `sends a step 2 whose frame is exactly ${MAX_MESSAGE_BYTES} bytes as one frame, byte for byte as before (%s)`,
    (_, moved) => {
      const server = boardWithStep2Of(MAX_MESSAGE_BYTES, moved);
      const empty = Y.encodeStateVector(new Y.Doc());

      const frames = answer(server, empty);

      expectOneStep2(frames, server, empty);
      expect(frames[0]?.byteLength).toBe(MAX_MESSAGE_BYTES);
    },
  );

  it.each(shapes)(
    'sends one a byte over in pieces, updates first and the step 2 last (%s)',
    (_, moved) => {
      const server = boardWithStep2Of(MAX_MESSAGE_BYTES + 1, moved);
      const client = new Y.Doc();

      const frames = answer(server, Y.encodeStateVector(client));

      expect(frames.length).toBeGreaterThan(1);
      expect(stepOf(frames[0] ?? new Uint8Array())).toBe(messageYjsUpdate);
      expect(receive(client, frames).at(-1)).toBe(messageYjsSyncStep2);
      expect(board(client)).toEqual(board(server));
    },
  );

  // Review of #152: boards whose diff fits one frame but whose pieces add up to far
  // more, since the splitter rewrites every run of replaced values. Each must still go
  // as one step 2. The pieces' size is checked too: it shows the splitter's rewrite ran
  // on these docs (it doesn't on a doc from a second copy of Yjs).
  it.each([
    [3_000, 5, 20],
    [3_100, 5, 20],
    [2_400, 8, 30],
  ])(
    'sends %i notes moved by %i clients (text %i) as one step 2 when it fits, however large the pieces',
    (notes, movers, textLength) => {
      const server = movedBoard(notes, movers, textLength);
      const empty = Y.encodeStateVector(new Y.Doc());
      const whole = syncStep2Frame(Y.encodeStateAsUpdate(server, empty));
      expect(whole.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      expect(piecesBytes(server)).toBeGreaterThan(MAX_MESSAGE_BYTES + 64 * 1024);

      expectOneStep2(answer(server, empty), server, empty);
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
    // A reconnect of a client that has it all, on a 20 MB board: the diff is tiny.
    const synced = Y.encodeStateVector(server);
    expectOneStep2(answer(server, synced), server, synced);
  });

  it('answers a client that holds nothing new, or all of it, with one step 2', () => {
    const server = docOfClient(1);
    addNotes(server, [5, 6]);
    const synced = new Y.Doc();
    Y.applyUpdate(synced, Y.encodeStateAsUpdate(server));

    for (const client of [synced, new Y.Doc()]) {
      const sv = Y.encodeStateVector(client);
      expectOneStep2(answer(server, sv), server, sv);
    }
  });

  it('throws on a state vector that does not decode, as before, without reporting a split failure', () => {
    const server = boardWithStep2Of(MAX_MESSAGE_BYTES + 1);
    const onSplitFail = vi.fn();
    for (const sv of [Uint8Array.of(5), Uint8Array.of(0xff, 0xff, 0xff), Uint8Array.of(2, 1)]) {
      expect(() => answer(server, sv, onSplitFail)).toThrow();
    }
    expect(onSplitFail).not.toHaveBeenCalled();
  });

  it('sends the whole diff as one step 2 and reports it when the splitter throws', () => {
    const server = boardWithStep2Of(MAX_MESSAGE_BYTES + 1);
    const empty = Y.encodeStateVector(new Y.Doc());
    const onSplitFail = vi.fn();
    splitFails.next = true;
    try {
      const frames = answer(server, empty, onSplitFail);

      expectOneStep2(frames, server, empty);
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

describe('catchUpFrames (#175)', { timeout: BOARD_TEST_TIMEOUT_MS }, () => {
  it.each([0.3, 3])(
    'cuts a %d MB catch-up like a step 2, every frame a sync update of at most 1 MB',
    (mb) => {
      const server = docOfClient(1);
      const behindAt = Y.encodeStateVector(server);
      addNotes(
        server,
        new Array<number>(Math.ceil((mb * 1_000_000) / 10_030)).fill(MAX_TEXT_LENGTH),
      );
      const client = new Y.Doc();
      const frames = catchUpFrames(server, behindAt, vi.fn());
      if (mb > 1) expect(frames.length).toBeGreaterThan(2);
      else expect(frames.length).toBe(1);
      for (const frame of frames) expect(frame.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      expect(receive(client, frames).every((step) => step === messageYjsUpdate)).toBe(true);
      expect(board(client)).toEqual(board(server));
    },
  );

  it('sends the diff whole as one update when the splitter throws', () => {
    const server = docOfClient(1);
    addNotes(server, new Array<number>(200).fill(MAX_TEXT_LENGTH));
    const onSplitFail = vi.fn();
    splitFails.next = true;
    try {
      const frames = catchUpFrames(server, new Uint8Array([0]), onSplitFail);
      const whole = updateFrame(Y.encodeStateAsUpdate(server));
      expect(frames.map((frame) => frame.byteLength)).toEqual([whole.byteLength]);
      expect(onSplitFail).toHaveBeenCalledOnce();
    } finally {
      splitFails.next = false;
    }
  });
});

/**
 * What a reload brings `old` (the live doc it replaces), as the room works it out:
 * the part of the reloaded doc's diff that is new to `old`, applied to it. Applied to
 * a copy, so `old` stays as the sockets have it.
 */
function missedOf(old: Y.Doc, fresh: Y.Doc): Uint8Array | null {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(old));
  const applied: Uint8Array[] = [];
  copy.on('update', (update: Uint8Array) => applied.push(update));
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(fresh, Y.encodeStateVector(old)));
  return applied.length === 0 ? null : Y.mergeUpdates(applied);
}

/** The frames a reload sends a socket that has `old`, as the room makes them. */
function reloaded(old: Y.Doc, fresh: Y.Doc, onSplitFail = vi.fn()): Uint8Array[] {
  const missed = missedOf(old, fresh);
  if (!missed) throw new Error('the reload brought nothing');
  return reloadFrames(fresh, Y.encodeStateVector(old), missed, onSplitFail);
}

/**
 * A live doc with one note left, and a reload of it that adds notes from another instance
 * (client 2) whose reload frame, sent whole, would be exactly `bytes`.
 */
function reloadOf(bytes: number) {
  const old = docOfClient(1);
  // A deleted note: the reloaded doc's diff carries the deletion, which the live doc
  // has, so the diff is a little larger than what the reload brings.
  deleteObjects(old, addNotes(old, [30, 30]).slice(1));
  const build = (lengths: number[]) => {
    const fresh = docOfClient(2);
    Y.applyUpdate(fresh, Y.encodeStateAsUpdate(old));
    addNotes(fresh, lengths);
    return fresh;
  };
  const size = (lengths: number[]) =>
    updateFrame(missedOf(old, build(lengths)) ?? new Uint8Array()).byteLength;
  return { old, fresh: build(lengthsForSize(bytes, size)) };
}

/** A socket that had `old` takes in the frames, every one a plain update, structs applying in order. */
function expectReloadBrings(old: Y.Doc, fresh: Y.Doc, frames: Uint8Array[]) {
  const socket = new Y.Doc();
  Y.applyUpdate(socket, Y.encodeStateAsUpdate(old));
  const expected = union(old, fresh);
  for (const frame of frames) {
    expect(frame.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(receive(socket, [frame])).toEqual([messageYjsUpdate]);
    expect(socket.store.pendingStructs).toBeNull();
  }
  expect(board(socket)).toEqual(board(expected));
  expectNothingPending(socket);
}

describe('reloadFrames (#235)', { timeout: BOARD_TEST_TIMEOUT_MS }, () => {
  it.each([MAX_MESSAGE_BYTES - 1, MAX_MESSAGE_BYTES])(
    'sends a reload whose frame is %i bytes as one update, byte for byte as before',
    (bytes) => {
      const { old, fresh } = reloadOf(bytes);
      const whole = updateFrame(missedOf(old, fresh) ?? new Uint8Array());
      expect(whole.byteLength).toBe(bytes);

      const frames = reloaded(old, fresh);

      expect(frames.map((frame) => frame.byteLength)).toEqual([bytes]);
      expect(Buffer.from(frames[0] ?? []).equals(Buffer.from(whole))).toBe(true);
      expectReloadBrings(old, fresh, frames);
    },
  );

  it('sends one a byte over in pieces under the limit, each a plain update', () => {
    const { old, fresh } = reloadOf(MAX_MESSAGE_BYTES + 1);
    const onSplitFail = vi.fn();

    const frames = reloaded(old, fresh, onSplitFail);

    expect(frames.length).toBeGreaterThan(1);
    expectReloadBrings(old, fresh, frames);
    expect(onSplitFail).not.toHaveBeenCalled();
  });

  it('cuts a 20 MB backlog into pieces of about 512 KiB', () => {
    const old = docOfClient(1);
    addNotes(old, [30]);
    const fresh = docOfClient(2);
    Y.applyUpdate(fresh, Y.encodeStateAsUpdate(old));
    addNotes(fresh, new Array<number>(2_000).fill(MAX_TEXT_LENGTH));
    expect(sizeOf(fresh)).toBeGreaterThan(20_000_000);

    const frames = reloaded(old, fresh);

    expect(frames.length).toBeGreaterThanOrEqual(38);
    for (const frame of frames)
      expect(frame.byteLength).toBeLessThanOrEqual(MAX_UPDATE_PIECE_BYTES + 8);
    expectReloadBrings(old, fresh, frames);
  });

  it('sends the diff whole as one update and reports it when the splitter throws', () => {
    const { old, fresh } = reloadOf(MAX_MESSAGE_BYTES + 1);
    const onSplitFail = vi.fn();
    splitFails.next = true;
    try {
      const frames = reloaded(old, fresh, onSplitFail);

      const whole = updateFrame(Y.encodeStateAsUpdate(fresh, Y.encodeStateVector(old)));
      expect(frames.map((frame) => frame.byteLength)).toEqual([whole.byteLength]);
      expect(onSplitFail).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'splitter bug' }),
      );
    } finally {
      splitFails.next = false;
    }
  });

  // The live doc and the reload part ways (review of #152's shapes): the live doc holds
  // content the store lacks (a rejected update, edits not yet stored), the reload holds
  // 1–3 writers' concurrent edits of the same notes, props replaced 1..4 times in a row,
  // text edits, deletes and creates, plus over a frame of new state. A socket that had
  // the live doc ends with both.
  it.each([0, 1, 2, 3, 4])(
    'seed %i: a reload apart from the live doc brings a socket to both',
    (seed) => {
      const rand = random(9_000 + seed);
      const { server: fresh, client: old } = concurrentHistory(rand, 200, MAX_MESSAGE_BYTES * 1.2);

      const frames = reloaded(old, fresh);

      expect(frames.length).toBeGreaterThan(1);
      expectReloadBrings(old, fresh, frames);
    },
  );
});
