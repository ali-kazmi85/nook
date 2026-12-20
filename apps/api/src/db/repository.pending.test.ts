import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as Y from 'yjs';
import { applyValidatedUpdate } from '@nook/shared';
import { createDb, type DbHandle } from './client';
import { covers, parses } from './merge';
import { appendUpdate, compact, createBoardIfAbsent, loadBoardState } from './repository';
import { boardSnapshots, boardUpdates } from './schema';
import { testDatabaseUrl } from './test-database';
import { addNote, noteTexts } from '../test/board';
import { BOGUS_CLIENT, bogusDelete, bogusStruct, pendingFlip } from '../test/corrupt-updates';
import { session } from '../test/sessions';

const databaseUrl = testDatabaseUrl();

/** Every struct clock (Skip structs left out) and deleted clock of `update`, as keys. */
function clocksOf(update: Uint8Array): string[] {
  const { structs, ds } = Y.decodeUpdate(update);
  const keys: string[] = [];
  for (const struct of structs) {
    if (struct instanceof Y.Skip) continue;
    for (let i = 0; i < struct.length; i++) keys.push(`${struct.id.client}:${struct.id.clock + i}`);
  }
  for (const [client, items] of ds.clients) {
    for (const { clock, len } of items) {
      for (let i = 0; i < len; i++) keys.push(`d${client}:${clock + i}`);
    }
  }
  return keys;
}

describe.skipIf(!databaseUrl)(
  'pending content in snapshots, one generation (#215, Postgres)',
  () => {
    let handle: DbHandle;

    beforeAll(() => {
      handle = createDb(databaseUrl as string);
    });

    afterAll(async () => {
      await handle.close();
    });

    /** A board edited by one doc; `note` appends one note as one row and returns its update. */
    async function board() {
      const { board } = await createBoardIfAbsent(handle.db, `pending-${randomUUID()}`, 'Pending');
      const doc = new Y.Doc();
      const append = (update: Uint8Array) => appendUpdate(handle.db, board.id, update);
      const note = async (text: string) => {
        const before = Y.encodeStateVector(doc);
        addNote(doc, text);
        const update = Y.encodeStateAsUpdate(doc, before);
        await append(update);
        return update;
      };
      return { id: board.id, doc, append, note };
    }

    async function snapshotOf(boardId: string) {
      const [row] = await handle.db
        .select()
        .from(boardSnapshots)
        .where(eq(boardSnapshots.boardId, boardId));
      if (!row) throw new Error('no snapshot');
      return row;
    }

    async function storedRows(boardId: string) {
      return handle.db
        .select({ seq: boardUpdates.seq, update: boardUpdates.update })
        .from(boardUpdates)
        .where(eq(boardUpdates.boardId, boardId))
        .orderBy(boardUpdates.seq);
    }

    /** Note texts of a doc built from `updates` merged (those that parse). */
    function textsOf(updates: Uint8Array[]): string[] {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.mergeUpdates(updates.filter(parses)));
      return noteTexts(doc);
    }

    /**
     * The review's trace: client A writes a0..a3, the a1 row is corrupted in storage,
     * client B (which saw all of A's notes) edits, and compactions run in between. Returns
     * the board, A's updates and the corrupt row's seq.
     */
    async function corruptedTrace() {
      const b = await board();
      const a = [await b.note('a0'), await b.note('a1'), await b.note('a2'), await b.note('a3')];
      const seqs = await storedSeqs(b.id);
      const lost = seqs[1] as number;
      await handle.db
        .update(boardUpdates)
        .set({ update: new Uint8Array([0xde, 0xad, 0xbe]) })
        .where(eq(boardUpdates.seq, lost));
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(b.doc));
      const edit = async (text: string) => {
        const before = Y.encodeStateVector(other);
        addNote(other, text);
        await b.append(Y.encodeStateAsUpdate(other, before));
      };
      return { b, a, seqs, lost, other, edit };
    }

    /**
     * The exact oracle: whether the server (snapshot, previous generation and every
     * stored row) holds every struct clock and deleted clock of each of `updates`. Clock
     * by clock, so content after a gap counts only for the clocks it really holds.
     */
    async function serverHolds(boardId: string, updates: Uint8Array[]): Promise<boolean> {
      const { state, previousState } = await snapshotOf(boardId);
      const rows = (await storedRows(boardId)).map((r) => r.update);
      const held = new Set(
        [state, previousState as Uint8Array, ...rows].filter(parses).flatMap(clocksOf),
      );
      return updates.every((u) => clocksOf(u).every((clock) => held.has(clock)));
    }

    /** Whether every update in `updates` is held, as bytes, by a stored row of the board. */
    async function storedAsRows(boardId: string, updates: Uint8Array[]) {
      const rows = (await storedRows(boardId)).map((r) => Buffer.from(r.update).toString('hex'));
      return updates.every((u) => rows.includes(Buffer.from(u).toString('hex')));
    }

    async function storedSeqs(boardId: string): Promise<number[]> {
      const rows = await handle.db
        .select({ seq: boardUpdates.seq })
        .from(boardUpdates)
        .where(eq(boardUpdates.boardId, boardId));
      return rows.map((r) => r.seq).sort((a, b) => a - b);
    }

    /** The board as the gateway loads it, and whether that live doc accepts an edit. */
    async function live(boardId: string) {
      const { update } = await loadBoardState(handle.db, boardId);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, update);
      const pending = doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
      const texts = noteTexts(doc);
      const editor = new Y.Doc();
      Y.applyUpdate(editor, update);
      const before = Y.encodeStateVector(editor);
      addNote(editor, 'edit');
      const edit = applyValidatedUpdate(doc, Y.encodeStateAsUpdate(editor, before), {
        stateBytes: update.byteLength,
      });
      return { update, texts, pending, takesWrites: edit.ok };
    }

    it('AC2: a crafted bogus pending struct and deletion leave the stored snapshot at the second compaction', async () => {
      const b = await board();
      for (let i = 0; i < 3; i++) await b.note(`n${i}`);
      const struct = bogusStruct();
      const deletion = bogusDelete();
      const bogusSeqs = [await b.append(struct), await b.append(deletion)];
      // Before any compaction the loaded board holds them pending and takes no writes.
      expect(await live(b.id)).toMatchObject({ pending: true, takesWrites: false });

      await compact(handle.db, b.id);
      const s1 = await snapshotOf(b.id);
      expect(covers(s1.state, struct)).toBe(true);
      expect(covers(s1.state, deletion)).toBe(true);
      // Loads after the compaction leave them out, so the board takes writes again.
      expect(await live(b.id)).toMatchObject({
        pending: false,
        takesWrites: true,
        texts: noteTexts(b.doc),
      });

      await b.note('later');
      const result = await compact(handle.db, b.id);
      const s2 = await snapshotOf(b.id);

      expect(result).toEqual({ rows: 1, corrupt: [], corruptSnapshot: null });
      expect(covers(s2.state, struct)).toBe(false);
      expect(covers(s2.state, deletion)).toBe(false);
      expect(Y.decodeUpdate(s2.state).structs.some((s) => s.id.client === BOGUS_CLIENT)).toBe(
        false,
      );
      expect(await live(b.id)).toMatchObject({ pending: false, texts: noteTexts(b.doc) });
      // The coverage check passed: the rows s1 covered are deleted and nothing was rebuilt,
      // except the rows whose content s2 left out: they stay, as corrupt rows do.
      const later = (await storedSeqs(b.id)).at(-1) as number;
      expect(await storedSeqs(b.id)).toEqual([...bogusSeqs, later]);

      // The next compaction checks s2 against s1 plus the row between, and keeps it.
      await b.note('third');
      expect(await compact(handle.db, b.id)).toEqual({
        rows: 1,
        corrupt: [],
        corruptSnapshot: null,
      });
      expect(covers((await snapshotOf(b.id)).state, struct)).toBe(false);
      expect(await storedSeqs(b.id)).toEqual([...bogusSeqs, (await storedSeqs(b.id)).at(-1)]);
      expect((await storedSeqs(b.id)).at(-1)).toBeGreaterThan(later);
    });

    it('AC2: the #145 AC5 pending struct integrates when its missing row arrives after the first compaction', async () => {
      const b = await board();
      await b.note('n0');
      const missing = await b.note('n1');
      await b.note('n2');
      await b.note('n3');
      const seqs = await storedSeqs(b.id);
      await handle.db
        .update(boardUpdates)
        .set({ update: new Uint8Array([0xde, 0xad, 0xbe]) })
        .where(eq(boardUpdates.seq, seqs[1] as number));

      expect((await compact(handle.db, b.id)).corrupt).toEqual([seqs[1]]);
      const loaded = await live(b.id);
      expect(loaded).toMatchObject({ pending: false, texts: ['n0'] });

      // The client that holds it sends it again; the live doc takes it and it's stored.
      const doc = new Y.Doc();
      Y.applyUpdate(doc, loaded.update);
      expect(applyValidatedUpdate(doc, missing, { stateBytes: 0 }).ok).toBe(true);
      await b.append(missing);
      // Loads integrate it with the rows the snapshot holds pending, before any compaction.
      expect(await live(b.id)).toMatchObject({ pending: false, texts: noteTexts(b.doc) });
      await compact(handle.db, b.id);

      const s2 = await snapshotOf(b.id);
      expect(noteTexts(b.doc)).toEqual(['n0', 'n1', 'n2', 'n3']);
      expect(await live(b.id)).toMatchObject({ pending: false, texts: noteTexts(b.doc) });
      const fromSnapshot = new Y.Doc();
      Y.applyUpdate(fromSnapshot, s2.state);
      expect(noteTexts(fromSnapshot)).toEqual(noteTexts(b.doc));
      // The corrupt row is still kept for an operator (#23).
      expect(await storedSeqs(b.id)).toContain(seqs[1]);
    });

    it('no compaction removes the last server copy: rows whose content expires stay (review trace)', async () => {
      const { b, a, lost, other, edit } = await corruptedTrace();
      const [, a1, a2, a3] = a as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];

      await compact(handle.db, b.id); // C1: the snapshot holds a2 and a3 pending
      expect((await live(b.id)).texts).toEqual(['a0']);
      await edit('b0');
      await compact(handle.db, b.id); // C2: a2 and a3 expire from the snapshot
      await edit('b1');
      await compact(handle.db, b.id); // C3: C1's snapshot is overwritten

      const s3 = await snapshotOf(b.id);
      expect(covers(s3.state, a2)).toBe(false);
      expect(covers(s3.previousState as Uint8Array, a2)).toBe(false);
      // a2 and a3 stay as stored rows, next to the corrupt a1 row.
      expect(await storedAsRows(b.id, [a2, a3])).toBe(true);
      expect(await storedSeqs(b.id)).toContain(lost);
      // Recoverable: the snapshot, the stored rows and a1 sent again give every note.
      const rows = (await storedRows(b.id)).map((r) => r.update);
      expect(textsOf([s3.state, ...rows, a1])).toEqual(noteTexts(other));
      expect(await live(b.id)).toMatchObject({ pending: false, texts: ['a0', 'b0', 'b1'] });
      // Later compactions keep them too.
      await edit('b2');
      await compact(handle.db, b.id);
      expect(await storedAsRows(b.id, [a2, a3])).toBe(true);
    });

    it('with an unusable previous generation nothing expires, nothing is rebuilt, and nothing is lost', async () => {
      const { b, a, other, edit } = await corruptedTrace();
      const [, a1, a2, a3] = a as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
      await compact(handle.db, b.id);
      await handle.db
        .update(boardSnapshots)
        .set({ previousState: new Uint8Array([0xde, 0xad]) })
        .where(eq(boardSnapshots.boardId, b.id));

      for (let i = 0; i < 5; i++) {
        await edit(`b${i}`);
        expect(await compact(handle.db, b.id)).toMatchObject({ corruptSnapshot: null });
        const { state } = await snapshotOf(b.id);
        const rows = (await storedRows(b.id)).map((r) => r.update);
        expect(textsOf([state, ...rows, a1]), `compaction ${i + 2}`).toEqual(
          noteTexts(other).filter((t) => !t.startsWith('b') || Number(t.slice(1)) <= i),
        );
      }
      // Once the rows are read again, a2 and a3 expire from the snapshot and their rows stay.
      expect(covers((await snapshotOf(b.id)).state, a2)).toBe(false);
      expect(await storedAsRows(b.id, [a2, a3])).toBe(true);
    });

    it('a healed snapshot keeps the pending content of its previous generation whose rows are gone', async () => {
      const { b, a, other, edit } = await corruptedTrace();
      const [, a1, a2, a3] = a as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
      await compact(handle.db, b.id); // the snapshot holds a2 and a3 pending
      await edit('b0');
      await compact(handle.db, b.id); // it becomes the previous generation
      // As after a compaction from before #215: the rows a2 and a3 came from are gone.
      const rows = await storedRows(b.id);
      const hex = (u: Uint8Array) => Buffer.from(u).toString('hex');
      const gone = rows.filter((r) => [hex(a2), hex(a3)].includes(hex(r.update)));
      expect(gone).toHaveLength(2);
      for (const { seq } of gone)
        await handle.db.delete(boardUpdates).where(eq(boardUpdates.seq, seq));
      await handle.db
        .update(boardSnapshots)
        .set({ state: new Uint8Array([0xde, 0xad]) })
        .where(eq(boardSnapshots.boardId, b.id));

      // A keeps writing after the gap, so its later rows reach past a2 and a3.
      const later = [await b.note('a4')];
      expect(await compact(handle.db, b.id)).toMatchObject({ corruptSnapshot: expect.any(Number) });
      for (let i = 5; i < 9; i++) {
        later.push(await b.note(`a${i}`));
        expect(await compact(handle.db, b.id)).toMatchObject({ corruptSnapshot: null });
        expect(await serverHolds(b.id, [a2, a3, ...later]), `after a${i}`).toBe(true);
      }

      // With no row left to hold them, a2 and a3 never expire from the snapshot.
      const { state } = await snapshotOf(b.id);
      const both = new Set([...noteTexts(b.doc), ...noteTexts(other)]);
      expect(textsOf([state, a1])).toEqual([...both].sort());
    });

    it('the author writing on after the gap loses nothing over many compactions (review trace 3)', async () => {
      const { b, a } = await corruptedTrace();
      const [a0, a1, a2, a3] = a as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
      await compact(handle.db, b.id); // C1, after a3
      const later: Uint8Array[] = [];
      for (let i = 4; i < 9; i++) {
        later.push(await b.note(`a${i}`));
        await compact(handle.db, b.id);
        // Every row A sent, except the corrupted a1, is still on the server.
        expect(await serverHolds(b.id, [a0, a2, a3, ...later]), `after a${i}`).toBe(true);
      }
      const { state, previousState } = await snapshotOf(b.id);
      const rows = (await storedRows(b.id)).map((r) => r.update);
      expect(textsOf([state, previousState as Uint8Array, ...rows, a1])).toEqual(noteTexts(b.doc));
    });

    it('content from rows that are gone never expires, even with later rows of its client', async () => {
      const { b, a, lost } = await corruptedTrace();
      const [a0, a1, a2, a3] = a as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
      await compact(handle.db, b.id); // the snapshot holds a2 and a3 pending
      // As after a compaction from before #215: the rows the snapshot was merged from are gone.
      for (const { seq } of await storedRows(b.id)) {
        if (seq !== lost) await handle.db.delete(boardUpdates).where(eq(boardUpdates.seq, seq));
      }
      const later: Uint8Array[] = [];
      for (let i = 4; i < 9; i++) {
        later.push(await b.note(`a${i}`));
        expect(await compact(handle.db, b.id)).toMatchObject({ corruptSnapshot: null });
        expect(await serverHolds(b.id, [a0, a2, a3, ...later]), `after a${i}`).toBe(true);
      }
      expect(textsOf([(await snapshotOf(b.id)).state, a1])).toEqual(noteTexts(b.doc));
    });

    /**
     * Seeded generator over Postgres: sessions from `test/sessions.ts` (1–3 clients,
     * concurrent edits, delete-only rows, reconnect batches) appended row by row, with
     * one corrupted row (a bogus struct or deletion, a bit flip that leaves content
     * pending, or a row replaced by garbage whose content is sent again soon, late or
     * never), compactions at random cuts, and the previous generation made unusable
     * before some of them (the `keptAfter` path).
     */
    it('over generated boards, no compaction removes the last server copy of a row, and none rebuilds', async () => {
      const seen = { unusable: 0, expired: 0, late: 0, never: 0, keptRows: 0 };
      const SHAPES = ['bogus struct', 'bogus deletion', 'bit flip', 'garbage'] as const;
      for (let seed = 1; seed <= 320; seed++) {
        const { log, pick } = session(seed);
        if (log.length < 3) continue;
        const shape = SHAPES[seed % SHAPES.length] as (typeof SHAPES)[number];
        const at = pick(log.length);
        const updates = [...log];
        let injected: Uint8Array | null = null;
        if (shape === 'bogus struct') injected = bogusStruct(BOGUS_CLIENT + seed);
        if (shape === 'bogus deletion') injected = bogusDelete(100 + (seed % 27));
        if (injected) updates.splice(at, 0, injected);
        if (shape === 'bit flip') {
          const flipped = pendingFlip(updates, at);
          if (!flipped) continue;
          updates[at] = flipped;
        }
        if (shape === 'garbage') {
          const lostUpdate = updates[at] as Uint8Array;
          updates[at] = new Uint8Array([0xde, 0xad, 0xbe]);
          // Sent again soon, late, or never.
          const when = pick(3);
          if (when < 2) updates.splice(at + 1 + (when === 0 ? 1 : 12), 0, lostUpdate);
          if (when === 1) seen.late += 1;
          if (when === 2) seen.never += 1;
        }
        const b = await board();
        const label = `seed ${seed} (${shape})`;
        const sent: Uint8Array[] = [];
        // Then a few clean rows, so the corrupted content goes through several generations.
        const filler = new Y.Doc();
        filler.clientID = 900_000 + seed;
        for (let i = 0; i < 12; i++) {
          const before = Y.encodeStateVector(filler);
          addNote(filler, `f${i}`);
          updates.push(Y.encodeStateAsUpdate(filler, before));
        }
        for (let i = 0, next = 1 + pick(4); i < updates.length; i++) {
          const update = updates[i] as Uint8Array;
          await b.append(update);
          if (update !== updates[at] || shape !== 'garbage') sent.push(update);
          if (i + 1 < next && i + 1 < updates.length) continue;
          next += 1 + pick(4);
          const snap = await handle.db
            .select({ id: boardSnapshots.boardId })
            .from(boardSnapshots)
            .where(eq(boardSnapshots.boardId, b.id));
          if (snap.length > 0 && pick(4) === 0) {
            await handle.db
              .update(boardSnapshots)
              .set({ previousState: new Uint8Array([0xde, 0xad]) })
              .where(eq(boardSnapshots.boardId, b.id));
            seen.unusable += 1;
          }
          const before = snap.length > 0 ? (await snapshotOf(b.id)).state : null;
          const result = await compact(handle.db, b.id);
          expect(result.corruptSnapshot, label).toBeNull();
          const { state } = await snapshotOf(b.id);
          // Every row sent so far is still on the server: in the snapshot, the previous
          // generation or a stored row.
          expect(await serverHolds(b.id, sent), label).toBe(true);
          const held = new Set(clocksOf(state));
          if (before && !clocksOf(before).every((k) => held.has(k))) seen.expired += 1;
        }
        // Content that waited on what a client sent again integrates; the rest is kept.
        if (injected) {
          const { state } = await snapshotOf(b.id);
          expect(covers(state, injected), label).toBe(false);
          expect(await storedAsRows(b.id, [injected]), label).toBe(true);
          seen.keptRows += 1;
        }
      }
      expect(seen.unusable).toBeGreaterThan(400);
      expect(seen.expired).toBeGreaterThan(240);
      expect(seen.late).toBeGreaterThan(12);
      expect(seen.never).toBeGreaterThan(12);
      expect(seen.keptRows).toBeGreaterThan(120);
    }, 300_000);
  },
);
