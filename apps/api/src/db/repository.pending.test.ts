import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as Y from 'yjs';
import { applyValidatedUpdate } from '@nook/shared';
import { createDb, type DbHandle } from './client';
import { covers } from './merge';
import { appendUpdate, compact, createBoardIfAbsent, loadBoardState } from './repository';
import { boardSnapshots, boardUpdates } from './schema';
import { testDatabaseUrl } from './test-database';
import { addNote, noteTexts } from '../test/board';
import { BOGUS_CLIENT, bogusDelete, bogusStruct } from '../test/corrupt-updates';

const databaseUrl = testDatabaseUrl();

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
      await b.append(struct);
      await b.append(deletion);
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
      // The coverage check passed: the rows s1 covered are deleted and nothing was rebuilt.
      expect(await storedSeqs(b.id)).toHaveLength(1);

      // The next compaction checks s2 against s1 plus the row between, and keeps it.
      await b.note('third');
      expect(await compact(handle.db, b.id)).toEqual({
        rows: 1,
        corrupt: [],
        corruptSnapshot: null,
      });
      expect(covers((await snapshotOf(b.id)).state, struct)).toBe(false);
      expect(await storedSeqs(b.id)).toHaveLength(1);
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
  },
);
