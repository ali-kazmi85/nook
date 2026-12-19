import {
  deleteObjects,
  editObjectText,
  getObjectsSorted,
  MAX_MESSAGE_BYTES,
  MAX_TEXT_LENGTH,
  MAX_UPDATE_PIECE_BYTES,
  updateObject,
} from '@nook/shared';
import { addNotes, docOfClient, lengthsForSize } from '@nook/shared/test-fixtures';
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
  sv: Y.decodeStateVector(Y.encodeStateVector(doc)),
});

/** Checks the answer to `client`'s step 1 brings it to `server`'s board, step 2 last. */
function expectAnswer(server: Y.Doc, client: Y.Doc) {
  const onSplitFail = vi.fn();
  const frames = syncStep2Frames(server, Y.encodeStateVector(client), onSplitFail);
  const expected = new Y.Doc();
  Y.applyUpdate(expected, Y.encodeStateAsUpdate(client));
  Y.applyUpdate(expected, Y.encodeStateAsUpdate(server));
  const steps = receive(client, frames);
  // Synced only on the last frame: every earlier one is a plain update.
  expect(steps.at(-1)).toBe(messageYjsSyncStep2);
  expect(steps.slice(0, -1).every((step) => step === messageYjsUpdate)).toBe(true);
  for (const frame of frames) expect(frame.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
  expect(board(client)).toEqual(board(expected));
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

describe('syncStep2Frames (#152)', () => {
  it(`sends a step 2 whose frame is exactly ${MAX_MESSAGE_BYTES} bytes as one frame, byte for byte as before`, () => {
    const server = boardWithStep2Of(MAX_MESSAGE_BYTES);
    const empty = Y.encodeStateVector(new Y.Doc());

    const frames = syncStep2Frames(server, empty, vi.fn());

    expect(frames).toEqual([syncStep2Frame(Y.encodeStateAsUpdate(server, empty))]);
    expect(frames[0]?.byteLength).toBe(MAX_MESSAGE_BYTES);
  });

  it('sends one a byte over in pieces, updates first and the step 2 last', () => {
    const server = boardWithStep2Of(MAX_MESSAGE_BYTES + 1);

    const frames = expectAnswer(server, new Y.Doc());

    expect(frames.length).toBeGreaterThan(1);
    expect(stepOf(frames[0] ?? new Uint8Array())).toBe(messageYjsUpdate);
  });

  it('cuts a 20 MB board into pieces of about 512 KiB, none over the piece limit', () => {
    const server = docOfClient(1);
    addNotes(server, new Array<number>(2_000).fill(MAX_TEXT_LENGTH));
    expect(Y.encodeStateAsUpdate(server).byteLength).toBeGreaterThan(20_000_000);

    const frames = expectAnswer(server, new Y.Doc());

    expect(frames.length).toBeGreaterThanOrEqual(38);
    for (const frame of frames)
      expect(frame.byteLength).toBeLessThanOrEqual(MAX_UPDATE_PIECE_BYTES + 8);
  });

  it('answers a client that holds nothing new, or all of it, with one step 2', () => {
    const server = docOfClient(1);
    addNotes(server, [5, 6]);
    const synced = new Y.Doc();
    Y.applyUpdate(synced, Y.encodeStateAsUpdate(server));

    for (const client of [synced, new Y.Doc()]) {
      const sv = Y.encodeStateVector(client);
      expect(syncStep2Frames(server, sv, vi.fn())).toEqual([
        syncStep2Frame(Y.encodeStateAsUpdate(server, sv)),
      ]);
    }
  });

  it('throws on a state vector that does not decode, as before', () => {
    const server = boardWithStep2Of(MAX_MESSAGE_BYTES + 1);
    for (const sv of [Uint8Array.of(5), Uint8Array.of(0xff, 0xff, 0xff), Uint8Array.of(2, 1)]) {
      expect(() => syncStep2Frames(server, sv, vi.fn())).toThrow();
    }
  });

  it('sends the whole diff as one step 2 and reports it when the splitter throws', () => {
    const server = boardWithStep2Of(MAX_MESSAGE_BYTES + 1);
    const empty = Y.encodeStateVector(new Y.Doc());
    const onSplitFail = vi.fn();
    splitFails.next = true;
    try {
      const frames = syncStep2Frames(server, empty, onSplitFail);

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
});
