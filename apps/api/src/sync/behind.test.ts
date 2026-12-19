import { HEARTBEAT_FRAME, SyncMessage } from '@nook/shared';
import { docOfClient } from '@nook/shared/test-fixtures';
import * as encoding from 'lib0/encoding';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { addNote } from '../test/board';
import { BehindSockets } from './behind';
import {
  awarenessFrame,
  encodeAwarenessEntries,
  syncStep1Frame,
  syncStep2Frame,
  updateFrame,
} from './protocol';

const socket = (bufferedAmount = 0) => ({ bufferedAmount });

/** Updates from `clients` Yjs clients: each adds `notes` notes, one update apiece. */
function updates(clients: number[], notes: number) {
  const docs = clients.map((id) => docOfClient(id));
  const all: Uint8Array[] = [];
  for (const doc of docs) {
    doc.on('update', (update: Uint8Array) => all.push(update));
    for (let i = 0; i < notes; i++) addNote(doc, `${doc.clientID}-${i}`);
  }
  return { docs, all };
}

const frameOf = (type: number, payload?: Uint8Array) => {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, type);
  if (payload) encoding.writeVarUint8Array(encoder, payload);
  return encoding.toUint8Array(encoder);
};

describe('BehindSockets (#175)', () => {
  /** Every kind of frame the room may send a socket, and whether its skip can be noted. */
  const frames: [string, Uint8Array, boolean][] = [
    ['a doc update', updateFrame(updates([5], 1).all[0] ?? new Uint8Array()), true],
    ['a step 2 frame', syncStep2Frame(updates([5], 1).all[0] ?? new Uint8Array()), true],
    ['an empty doc update', updateFrame(Y.encodeStateAsUpdate(new Y.Doc())), true],
    ['a resync step 1', syncStep1Frame(Y.encodeStateVector(new Y.Doc())), true],
    [
      'presence',
      awarenessFrame(encodeAwarenessEntries([{ clientId: 3, clock: 1, json: '{}' }])),
      true,
    ],
    ['a heartbeat reply', HEARTBEAT_FRAME, true],
    ['a doc update that does not parse', updateFrame(Uint8Array.of(9, 9, 9)), false],
    ['presence that does not parse', awarenessFrame(Uint8Array.of(5)), false],
    ['a presence query', frameOf(SyncMessage.queryAwareness), false],
    ['an unknown message type', frameOf(99, Uint8Array.of(1)), false],
    ['an empty frame', new Uint8Array(), false],
    ['a truncated sync frame', Uint8Array.of(0), false],
  ];

  it.each(frames)('notes a skipped %s: %s', (_, frame, readable) => {
    const behind = new BehindSockets(1_000);
    const ws = socket(10);
    expect(behind.fallBehind(ws, frame)).toBe(readable);
    expect(behind.has(ws)).toBe(readable);
    const other = socket(10);
    behind.fallBehind(other, HEARTBEAT_FRAME);
    expect(behind.skip(other, frame)).toBe(readable);
  });

  it('refuses to note a frame for a socket that is not behind', () => {
    const behind = new BehindSockets(1_000);
    expect(behind.skip(socket(), HEARTBEAT_FRAME)).toBe(false);
  });

  it.each([
    [[5], 1],
    [[5, 6], 3],
    [[5, 6, 7], 2],
  ])(
    'starts the diff at the first skipped clock of each of clients %j, in any order',
    (clients, notes) => {
      const { docs, all } = updates(clients, notes);
      const live = new Y.Doc();
      for (const doc of docs) Y.applyUpdate(live, Y.encodeStateAsUpdate(doc));
      const orders = [all, [...all].reverse(), [...all.slice(1), ...all.slice(0, 1)]];
      for (const order of orders) {
        for (const skippedFrom of [0, all.length - 1]) {
          const behind = new BehindSockets(1_000);
          const ws = socket(1);
          const skipped = order.slice(skippedFrom);
          const [first = new Uint8Array(), ...rest] = skipped;
          behind.fallBehind(ws, updateFrame(first));
          for (const update of rest) behind.skip(ws, updateFrame(update));
          const missed = behind.take(ws, live);
          if (!missed?.stateVector) throw new Error('no state vector');
          // A client that had everything the receiver had, plus the diff, has every skipped update.
          const client = new Y.Doc();
          for (const update of order.slice(0, skippedFrom)) Y.applyUpdate(client, update);
          Y.applyUpdate(client, Y.encodeStateAsUpdate(live, missed.stateVector));
          expect(Y.encodeStateVector(client)).toEqual(Y.encodeStateVector(live));
          expect(behind.has(ws)).toBe(false);
        }
      }
    },
  );

  it('gives a state vector for a skipped update that only deletes, so the delete set goes', () => {
    const doc = docOfClient(5);
    const id = addNote(doc, 'gone');
    const deletes: Uint8Array[] = [];
    doc.on('update', (update: Uint8Array) => deletes.push(update));
    doc.getMap('objects').delete(id);
    const behind = new BehindSockets(1_000);
    const ws = socket(1);
    behind.fallBehind(ws, updateFrame(deletes[0] ?? new Uint8Array()));
    const missed = behind.take(ws, doc);
    expect(missed?.stateVector).toEqual(Y.encodeStateVector(doc));
  });

  it('gives no state vector when only presence, step 1s and heartbeats were skipped', () => {
    const behind = new BehindSockets(1_000);
    const ws = socket(1);
    behind.fallBehind(ws, HEARTBEAT_FRAME);
    behind.skip(
      ws,
      awarenessFrame(encodeAwarenessEntries([{ clientId: 3, clock: 1, json: '{}' }])),
    );
    behind.skip(
      ws,
      awarenessFrame(encodeAwarenessEntries([{ clientId: 4, clock: 2, json: 'null' }])),
    );
    behind.skip(ws, syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    expect(behind.take(ws, new Y.Doc())).toMatchObject({
      stateVector: null,
      presence: [3, 4],
      step1: true,
    });
    expect(behind.take(ws, new Y.Doc())).toBeNull();
  });

  it('sorts behind sockets into drained, progressing and stuck', () => {
    let now = 0;
    const behind = new BehindSockets(1_000, () => now);
    const drained = socket(100);
    const progressing = socket(100);
    const stuck = socket(100);
    for (const ws of [drained, progressing, stuck]) behind.fallBehind(ws, HEARTBEAT_FRAME);

    now = 600;
    drained.bufferedAmount = 0;
    progressing.bufferedAmount = 99;
    expect(behind.check()).toEqual({ drained: [drained], stuck: [] });
    // A socket catching up isn't checked again.
    expect(behind.check()).toEqual({ drained: [], stuck: [] });

    now = 1_000;
    expect(behind.check()).toEqual({ drained: [], stuck: [stuck] });
    expect(behind.has(stuck)).toBe(false);
    now = 1_599;
    expect(behind.check().stuck).toEqual([]);
    now = 1_600;
    expect(behind.check().stuck).toEqual([progressing]);
    expect(behind.size).toBe(1);
    behind.forget(drained);
    expect(behind.size).toBe(0);
  });
});
