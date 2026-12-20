import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { applyValidatedUpdate } from '@nook/shared';
import { applies, covers, mergeSkippingCorrupt, parses } from './merge';
import { addNote, noteTexts } from '../test/board';
import {
  BOGUS_CLIENT,
  appliesAfter,
  bogusDelete,
  bogusStruct,
  corruptions,
} from '../test/corrupt-updates';
import { session } from '../test/sessions';

type Row = { seq: number; update: Uint8Array };

const GARBAGE = new Uint8Array([0xde, 0xad, 0xbe]);

function merge(base: Uint8Array[], tail: Row[]) {
  const result = mergeSkippingCorrupt(base, tail);
  if (!result) throw new Error('snapshot reported corrupt');
  return result;
}

/** A doc (gc off, so nothing is collected) with `update` applied. */
function docOf(update: Uint8Array): Y.Doc {
  const doc = new Y.Doc({ gc: false });
  Y.applyUpdate(doc, update);
  return doc;
}

function hasPending(update: Uint8Array): boolean {
  const { store } = docOf(update);
  return store.pendingStructs !== null || store.pendingDs !== null;
}

/** Pending structs ([client, clock, end)) and pending deletions of a doc built from `update`. */
function pendingOf(update: Uint8Array) {
  const { store } = docOf(update);
  const structs = store.pendingStructs
    ? Y.decodeUpdateV2(store.pendingStructs.update).structs.map((s): [number, number, number] => [
        s.id.client,
        s.id.clock,
        s.id.clock + s.length,
      ])
    : [];
  const deletes: [number, number, number][] = [];
  if (store.pendingDs) {
    for (const [client, items] of Y.decodeUpdateV2(store.pendingDs).ds.clients) {
      for (const { clock, len } of items) deletes.push([client, clock, clock + len]);
    }
  }
  return { structs, deletes };
}

/** Whether every clock of `ranges` lies inside a struct (or deletion) of one of `rows`. */
function cameWith(ranges: [number, number, number][], rows: Uint8Array[], deletes: boolean) {
  const held = rows.flatMap((update) => {
    const { structs, ds } = Y.decodeUpdate(update);
    if (!deletes) {
      return structs.map((s): [number, number, number] => [
        s.id.client,
        s.id.clock,
        s.id.clock + s.length,
      ]);
    }
    return [...ds.clients].flatMap(([client, items]) =>
      items.map(({ clock, len }): [number, number, number] => [client, clock, clock + len]),
    );
  });
  // Per clock: adjacent ranges of two rows can come back joined.
  return ranges.every(([client, start, end]) =>
    Array.from({ length: end - start }, (_, i) => start + i).every((clock) =>
      held.some(([c, s, e]) => c === client && s <= clock && clock < e),
    ),
  );
}

/** The struct ranges of `update` for `client`. */
function structsOf(update: Uint8Array, client: number): number {
  return Y.decodeUpdate(update).structs.filter((s) => s.id.client === client).length;
}

/** One client's board: each note one row, seqs from 1. */
function board(notes: number) {
  const doc = new Y.Doc();
  doc.clientID = 5;
  const rows: Row[] = [];
  doc.on('update', (update: Uint8Array) => rows.push({ seq: rows.length + 1, update }));
  for (let i = 0; i < notes; i++) addNote(doc, `n${i}`, i);
  return { doc, rows };
}

/** A note by a client that holds the board `update`, as the gateway would get it. */
function freshEdit(update: Uint8Array): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  const before = Y.encodeStateVector(doc);
  addNote(doc, 'edit');
  return Y.encodeStateAsUpdate(doc, before);
}

/** Whether the gateway's live doc, loaded from `update`, accepts a client's edit. */
function takesWrites(update: Uint8Array) {
  const live = new Y.Doc();
  Y.applyUpdate(live, update);
  return applyValidatedUpdate(live, freshEdit(update), { stateBytes: update.byteLength });
}

describe('pending content stays in snapshots for one generation (#215)', () => {
  it('AC2: a crafted bogus pending struct and deletion are dropped by the second compaction', () => {
    const { doc, rows } = board(4);
    const struct = { seq: 5, update: bogusStruct() };
    const deletion = { seq: 6, update: bogusDelete() };
    const first = [...rows, struct, deletion];

    // Loaded from rows, the state holds them pending, and the gateway rejects every edit.
    const fromRows = merge([], first);
    expect(fromRows.corrupt).toEqual([]);
    expect(pendingOf(fromRows.update).structs.length).toBeGreaterThan(0);
    expect(pendingOf(fromRows.update).deletes).toEqual([[99, 3, 5]]);
    expect(takesWrites(fromRows.update)).toEqual({ ok: false, reason: 'missing-deps' });

    // The first compaction folds them in: content from the tail stays one generation.
    const s1 = merge([], first).update;
    expect(covers(s1, struct.update)).toBe(true);
    expect(covers(s1, deletion.update)).toBe(true);

    // A load after it leaves them out, so the board takes writes again.
    const served = merge([s1], []).update;
    expect(hasPending(served)).toBe(false);
    expect(noteTexts(docOf(served))).toEqual(noteTexts(doc));
    expect(takesWrites(served).ok).toBe(true);

    // The second compaction drops them for good; everything that integrates stays.
    const before = Y.encodeStateVector(doc);
    addNote(doc, 'later');
    const tail = [{ seq: 7, update: Y.encodeStateAsUpdate(doc, before) }];
    const s2 = merge([s1], tail).update;
    expect(hasPending(s2)).toBe(false);
    expect(structsOf(s2, BOGUS_CLIENT)).toBe(0);
    expect(covers(s2, struct.update)).toBe(false);
    expect(covers(s2, deletion.update)).toBe(false);
    expect(noteTexts(docOf(s2))).toEqual(noteTexts(doc));
    for (const row of [...rows, ...tail]) expect(covers(s2, row.update)).toBe(true);
    // The next compaction's coverage check (repository.ts) agrees, so nothing is rebuilt.
    expect(covers(s2, merge([s1], tail).update)).toBe(true);
    // And the generation after keeps it out.
    expect(structsOf(merge([s2], []).update, BOGUS_CLIENT)).toBe(0);
  });

  it('AC2: the #145 AC5 pending struct integrates when its missing row arrives before the next compaction', () => {
    const { doc, rows } = board(4);
    const missing = rows[1] as Row;
    const tail = rows.map((r) => (r === missing ? { ...r, update: GARBAGE } : r));
    const s1 = merge([], tail);
    expect(s1.corrupt).toEqual([2]);
    expect(hasPending(s1.update)).toBe(true);

    // A load after the compaction serves what integrates, so the board takes writes:
    // here, the missing row from a client that still holds it.
    const served = merge([s1.update], []).update;
    expect(hasPending(served)).toBe(false);
    expect(noteTexts(docOf(served))).toEqual(['n0']);
    const live = new Y.Doc();
    Y.applyUpdate(live, served);
    expect(applyValidatedUpdate(live, missing.update, { stateBytes: 0 }).ok).toBe(true);

    // Stored as a new row, it completes the structs the snapshot held pending.
    const s2 = merge([s1.update], [{ seq: 5, update: missing.update }]).update;
    expect(hasPending(s2)).toBe(false);
    expect(noteTexts(docOf(s2))).toEqual(noteTexts(doc));
    for (const row of rows) expect(covers(s2, row.update)).toBe(true);
  });

  it('AC2: a missing row that arrives only after the second compaction brings back itself alone', () => {
    const { rows } = board(4);
    const missing = rows[1] as Row;
    const tail = rows.map((r) => (r === missing ? { ...r, update: GARBAGE } : r));
    const s1 = merge([], tail).update;
    const edit = { seq: 5, update: freshEdit(merge([s1], []).update) };
    const s2 = merge([s1], [edit]).update;
    expect(hasPending(s2)).toBe(false);

    const s3 = merge([s2], [{ seq: 6, update: missing.update }]).update;

    expect(noteTexts(docOf(s3))).toEqual(['edit', 'n0', 'n1']);
  });

  it('pending content that comes with the tail stays, next to the snapshot it expires from', () => {
    const { rows } = board(3);
    const s1 = merge([], [...rows, { seq: 4, update: bogusStruct() }]).update;
    const other = bogusStruct(BOGUS_CLIENT + 1);

    const s2 = merge([s1], [{ seq: 5, update: other }]).update;

    expect(structsOf(s2, BOGUS_CLIENT)).toBe(0);
    expect(covers(s2, other)).toBe(true);
    expect(pendingOf(s2).structs.every(([client]) => client === BOGUS_CLIENT + 1)).toBe(true);
  });

  it('a tail with a skipped row still drops what the snapshot held pending', () => {
    const { doc, rows } = board(3);
    const s1 = merge([], [...rows, { seq: 4, update: bogusStruct() }]).update;
    const before = Y.encodeStateVector(doc);
    addNote(doc, 'later');
    const tail = [
      { seq: 5, update: GARBAGE },
      { seq: 6, update: Y.encodeStateAsUpdate(doc, before) },
    ];

    const s2 = merge([s1], tail);

    expect(s2.corrupt).toEqual([5]);
    expect(structsOf(s2.update, BOGUS_CLIENT)).toBe(0);
    expect(hasPending(s2.update)).toBe(false);
    expect(noteTexts(docOf(s2.update))).toEqual(noteTexts(doc));
  });

  it('a snapshot with no pending content and a tail with some is merged as before', () => {
    const { rows } = board(3);
    const s1 = merge([], rows).update;
    const tail = [{ seq: 4, update: bogusStruct() }];

    expect(merge([s1], tail).update).toEqual(Y.mergeUpdates([s1, ...tail.map((r) => r.update)]));
  });
});

/** Whether a doc built from `a` holds the same integrated content as one built from `b`. */
function sameContent(a: Uint8Array, b: Uint8Array): boolean {
  return Y.equalSnapshots(Y.snapshot(docOf(a)), Y.snapshot(docOf(b)));
}

const SHAPES = [
  'bogus struct',
  'bogus deletion',
  'bit flip left pending',
  'skipped row, re-sent later',
] as const;
type Shape = (typeof SHAPES)[number];

/**
 * A bit flip of `rows[at]` that parses, applies after the rows before it, is kept by the
 * merge of every row, and leaves content pending there: a corrupted row that yjs takes.
 */
function pendingFlip(rows: Uint8Array[], at: number): Uint8Array | null {
  const before = rows.slice(0, at);
  for (const bytes of corruptions(rows[at] as Uint8Array)) {
    if (!parses(bytes) || !appliesAfter(before, bytes)) continue;
    const all = [...before, bytes, ...rows.slice(at + 1)];
    const result = mergeSkippingCorrupt(
      [],
      all.map((update, i) => ({ seq: i + 1, update })),
    );
    if (result?.corrupt.length === 0 && hasPending(result.update)) return bytes;
  }
  return null;
}

/**
 * Generated sessions (1–3 clients, concurrent edits, delete-only rows, reconnect batches,
 * from `test/sessions.ts`) with one corrupted row injected, compacted at random cuts the
 * way repository.ts does: each snapshot is the previous one merged with the rows since.
 */
describe('pending expiry over generated sessions (#215)', () => {
  it('snapshots and loads hold only pending content from their own rows, and lose nothing that integrates', () => {
    const seen = new Map<Shape, number>();
    const targets = { deleteOnly: 0, reconnect: 0, multiClient: 0, expired: 0 };
    const resends = { inTime: 0, late: 0 };
    for (let seed = 1; seed <= 600; seed++) {
      const { log, reconnects, pick } = session(seed);
      if (log.length === 0) continue;
      const shape = SHAPES[seed % SHAPES.length] as Shape;
      const at = pick(log.length);
      const updates = [...log];
      let injected: Uint8Array | null = null;
      /** For a skipped row: its seq and the seq its content is sent again at. */
      let skip: { seq: number; resend: number } | null = null;
      if (shape === 'bogus struct') {
        injected = bogusStruct(BOGUS_CLIENT + seed);
        updates.splice(at, 0, injected);
      } else if (shape === 'bogus deletion') {
        injected = bogusDelete(100 + (seed % 27));
        updates.splice(at, 0, injected);
      } else if (shape === 'bit flip left pending') {
        const flipped = pendingFlip(updates, at);
        if (!flipped) continue;
        updates[at] = flipped;
      } else {
        // The skipped row's client sends its content again 1–8 rows later.
        const resend = Math.min(updates.length, at + 1 + pick(8));
        updates.splice(resend, 0, updates[at] as Uint8Array);
        updates[at] = GARBAGE;
        skip = { seq: at + 1, resend: resend + 1 };
        const row = log[at] as Uint8Array;
        if (Y.decodeUpdate(row).structs.length === 0) targets.deleteOnly += 1;
        if (reconnects.includes(at)) targets.reconnect += 1;
      }
      if (new Set(log.flatMap((u) => [...Y.parseUpdateMeta(u).to.keys()])).size > 1) {
        targets.multiClient += 1;
      }
      seen.set(shape, (seen.get(shape) ?? 0) + 1);
      const rows = updates.map((update, i) => ({ seq: i + 1, update }));
      const label = `seed ${seed} (${shape})`;

      let previous = Y.mergeUpdates([]);
      let previousUpto = 0;
      let snapshot: Uint8Array | null = null;
      let upto = 0;
      let generations = 0;
      /** Compactions that folded the skipped row, then its resend. */
      const folded = { skip: -1, resend: -1 };
      let late = false;
      // Cuts fall before, between and after the skip and the resend.
      for (let cut = 1 + pick(3), n = 0; upto < rows.length; cut += 1 + pick(4), n++) {
        const end = Math.min(cut, rows.length);
        if (skip && skip.seq <= end && folded.skip < 0) folded.skip = n;
        if (skip && skip.resend <= end && folded.resend < 0) folded.resend = n;
        // Past one generation, what waited on the skipped row is gone (the policy's bound).
        if (skip && folded.resend < 0 && folded.skip >= 0 && n > folded.skip) late = true;
        const cycle = rows.slice(upto, end);
        if (snapshot) {
          // repository.ts's coverage check passes, so no compaction rebuilds the snapshot.
          const between = rows.slice(previousUpto, upto);
          const expected = merge([previous], between).update;
          expect(covers(snapshot, expected), label).toBe(true);
        }
        const next: Uint8Array = merge(snapshot ? [snapshot] : [], cycle).update;
        expect(applies(next), label).toBe(true);
        // Its pending content came with this cycle's rows, never from older snapshots.
        const pending = pendingOf(next);
        const cycleUpdates = cycle.map((r) => r.update).filter(parses);
        expect(cameWith(pending.structs, cycleUpdates, false), label).toBe(true);
        expect(cameWith(pending.deletes, cycleUpdates, true), label).toBe(true);
        // A load serves the same: what a snapshot held pending is gone from it.
        const served = merge([next], []).update;
        expect(hasPending(served), label).toBe(false);
        // Nothing that integrates is lost: the same content as every row merged.
        const oracle = merge([], rows.slice(0, end)).update;
        if (shape !== 'bit flip left pending' && !late) {
          expect(sameContent(served, oracle), label).toBe(true);
        }
        if (injected && covers(next, injected)) generations += 1;
        if (injected && snapshot && covers(snapshot, injected) && !covers(next, injected)) {
          targets.expired += 1;
        }
        previous = snapshot ?? previous;
        previousUpto = upto;
        snapshot = next;
        upto = end;
      }
      // An injected row stays in at most one snapshot generation.
      expect(generations, label).toBeLessThanOrEqual(1);
      if (skip && !late) {
        // The skipped row's content arrives in time, and the rows that waited on it integrate.
        expect(sameContent(snapshot as Uint8Array, Y.mergeUpdates(log)), label).toBe(true);
      }
      if (skip) resends[late ? 'late' : 'inTime'] += 1;
    }
    for (const shape of SHAPES) expect(seen.get(shape) ?? 0, shape).toBeGreaterThan(100);
    expect(targets.deleteOnly).toBeGreaterThan(20);
    expect(targets.reconnect).toBeGreaterThan(15);
    expect(targets.multiClient).toBeGreaterThan(300);
    expect(targets.expired).toBeGreaterThan(200);
    expect(resends.inTime).toBeGreaterThan(60);
    expect(resends.late).toBeGreaterThan(30);
  }, 120_000);
});
