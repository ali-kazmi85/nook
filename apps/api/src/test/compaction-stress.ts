import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import type { Db } from '../db/client';
import { appendUpdate, compact, createBoardIfAbsent, loadBoardState } from '../db/repository';
import { addNote, noteTexts } from './board';

/** Concurrent compaction loops, and the pause between two compactions of one loop. */
const COMPACTORS = 2;
const COMPACT_GAP_MS = 20;

export interface StressOutcome {
  /** What both writers produced, merged locally. */
  expected: Y.Doc;
  /** What the database holds after the run. */
  loaded: Y.Doc;
  /** Compactions that folded at least one row while the writers were appending. */
  compactionsDuringWrites: number;
}

/**
 * `writers` docs each append `perWriter` updates to one board, one at a time, while two
 * compaction loops run on the board until they finish (the #23 stress test). Each update adds a
 * note or edits the writer's text, so a lost update shows up in the content.
 */
export async function stressCompaction(
  db: Db,
  { writers = 2, perWriter = 1_000 }: { writers?: number; perWriter?: number } = {},
): Promise<StressOutcome> {
  const { board } = await createBoardIfAbsent(db, `stress-${randomUUID()}`, 'Stress');
  const docs = Array.from({ length: writers }, () => new Y.Doc());
  const expected = new Y.Doc();

  let writing = true;
  let compactionsDuringWrites = 0;
  // Two loops, like the gateways of two instances (or one and the daily job) compacting
  // the same board at once.
  const compacting = Promise.all(
    Array.from({ length: COMPACTORS }, async () => {
      while (writing) {
        if ((await compact(db, board.id)).rows > 0) compactionsDuringWrites += 1;
        // A short gap keeps the loop from hogging the CPU that parallel test files share.
        await new Promise((resolve) => setTimeout(resolve, COMPACT_GAP_MS));
      }
    }),
  );

  try {
    await Promise.all(
      docs.map(async (doc, w) => {
        const text = doc.getText(`writer-${w}`);
        for (let i = 0; i < perWriter; i++) {
          const before = Y.encodeStateVector(doc);
          if (i % 2 === 0) addNote(doc, `w${w}-${i}`, i);
          else text.insert(text.length, `${i},`);
          const update = Y.encodeStateAsUpdate(doc, before);
          Y.applyUpdate(expected, update);
          await appendUpdate(db, board.id, update, `writer-${w}`);
        }
      }),
    );
  } finally {
    writing = false;
    await compacting;
  }

  const loaded = new Y.Doc();
  Y.applyUpdate(loaded, (await loadBoardState(db, board.id)).update);
  return { expected, loaded, compactionsDuringWrites };
}

/** Board content of a stress run, as plain values. */
export function stressContent(doc: Y.Doc, writers = 2) {
  return {
    notes: noteTexts(doc),
    texts: Array.from({ length: writers }, (_, w) => doc.getText(`writer-${w}`).toString()),
  };
}
