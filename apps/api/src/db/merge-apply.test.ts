import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { applies, covers, mergeSkippingCorrupt, parses, usableSnapshot } from './merge';
import { addNote, noteTexts } from '../test/board';
import {
  addFixedNote,
  appliesAfter,
  bogusStruct,
  corruptions,
  unappliableNote,
} from '../test/corrupt-updates';

vi.mock('yjs', async (importOriginal) => {
  const yjs = await importOriginal<typeof import('yjs')>();
  return {
    ...yjs,
    applyUpdate: vi.fn(yjs.applyUpdate),
    decodeUpdate: vi.fn(yjs.decodeUpdate),
    mergeUpdates: vi.fn(yjs.mergeUpdates),
  };
});

const { mergeUpdates: realMerge, applyUpdate: realApply } =
  await vi.importActual<typeof import('yjs')>('yjs');

afterEach(() => {
  vi.clearAllMocks();
  vi.mocked(Y.mergeUpdates).mockImplementation(realMerge);
  vi.mocked(Y.applyUpdate).mockImplementation(realApply);
});

type Row = { seq: number; update: Uint8Array };

/** One client's board: each note is one row. */
function board(notes: number, prefix = 'n') {
  const doc = new Y.Doc();
  const rows: Row[] = [];
  doc.on('update', (update: Uint8Array) => rows.push({ seq: rows.length + 1, update }));
  for (let i = 0; i < notes; i++) addNote(doc, `${prefix}${i}`, i);
  return { doc, rows };
}

/** The merged result as note texts; throws if it doesn't apply, so a bad result can't pass. */
function textsOf(update: Uint8Array): string[] {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return noteTexts(doc);
}

function merge(...args: Parameters<typeof mergeSkippingCorrupt>) {
  const result = mergeSkippingCorrupt(...args);
  if (!result) throw new Error('snapshot reported corrupt');
  return result;
}

const GARBAGE = new Uint8Array([0xde, 0xad, 0xbe]);

describe('yjs behaviour #145 is about', () => {
  it('a corrupted row can parse and still make Y.applyUpdate throw', () => {
    const { doc } = board(3);
    const state = Y.encodeStateAsUpdate(doc);
    const bad = unappliableNote(state, 'bad');

    expect(() => Y.decodeUpdate(bad)).not.toThrow();
    expect(() => Y.applyUpdate(new Y.Doc(), bad)).toThrow();
    expect(() => Y.applyUpdate(new Y.Doc(), Y.mergeUpdates([state, bad]))).toThrow();
    // The merge itself goes through, so #23's parse check lets it into a snapshot.
    expect(() => Y.mergeUpdates([state, bad])).not.toThrow();
  });
});

describe('applies and usableSnapshot (#145)', () => {
  it('a real state applies and is usable; a state that parses but fails to apply is neither', () => {
    const state = Y.encodeStateAsUpdate(board(3).doc);
    const bad = Y.mergeUpdates([state, unappliableNote(state, 'bad')]);

    expect(applies(state)).toBe(true);
    expect(usableSnapshot(state)).toBe(true);
    expect(parses(bad)).toBe(true);
    expect(applies(bad)).toBe(false);
    expect(usableSnapshot(bad)).toBe(false);
  });

  it('a snapshot that does not parse is not usable', () => {
    expect(usableSnapshot(GARBAGE)).toBe(false);
    expect(usableSnapshot(new Uint8Array(0))).toBe(false);
  });
});

/**
 * A board of `valid` notes from one client, with notes from fresh clients that parse but
 * don't apply put at `at` (tail indexes). With `snapshot`, the first two valid rows are
 * merged into the base.
 */
function withOffenders(valid: number, at: number[], snapshot: boolean) {
  const { doc, rows } = board(valid);
  const state = Y.encodeStateAsUpdate(doc);
  const base = snapshot ? [Y.mergeUpdates(rows.slice(0, 2).map((r) => r.update))] : [];
  const updates = (snapshot ? rows.slice(2) : rows).map((r) => r.update);
  const bad = new Set<Uint8Array>();
  for (const index of [...at].sort((a, b) => a - b)) {
    const note = unappliableNote(state, `bad${index}`);
    bad.add(note);
    updates.splice(index === -1 ? updates.length : index, 0, note);
  }
  const tail = updates.map((update, i) => ({ seq: 100 + i, update }));
  const offenders = tail.filter((r) => bad.has(r.update)).map((r) => r.seq);
  return { base, tail, texts: noteTexts(doc), offenders };
}

describe('mergeSkippingCorrupt skips rows that parse but do not apply (#145)', () => {
  const POSITIONS: [string, number[]][] = [
    ['first', [0]],
    ['in the middle', [3]],
    ['last', [-1]],
    ['two adjacent', [2, 3]],
    ['several apart', [0, 4, 8]],
    ['every other row', [0, 2, 4, 6]],
  ];

  for (const snapshot of [false, true]) {
    for (const [where, at] of POSITIONS) {
      it(`AC1/AC3: ${where}, ${snapshot ? 'with' : 'without'} a snapshot`, () => {
        const { base, tail, texts, offenders } = withOffenders(6, at, snapshot);
        expect(applies(Y.mergeUpdates([...base, ...tail.map((r) => r.update)]))).toBe(false);

        const result = merge(base, tail);

        expect(result.corrupt).toEqual(offenders);
        expect(applies(result.update)).toBe(true);
        expect(textsOf(result.update)).toEqual(texts);
      });
    }
  }

  it('AC1/AC3: a lone tail row, with no snapshot: an empty board', () => {
    const bad = unappliableNote(Y.mergeUpdates([]), 'bad');

    const result = merge([], [{ seq: 7, update: bad }]);

    expect(result.corrupt).toEqual([7]);
    expect(textsOf(result.update)).toEqual([]);
  });

  it('AC1/AC3: a lone tail row after a snapshot: the snapshot', () => {
    const { doc } = board(3);
    const state = Y.encodeStateAsUpdate(doc);

    const result = merge([state], [{ seq: 4, update: unappliableNote(state, 'bad') }]);

    expect(result.corrupt).toEqual([4]);
    expect(textsOf(result.update)).toEqual(noteTexts(doc));
  });

  it('AC3: alongside rows that do not parse, reported together in seq order', () => {
    const { base, tail, texts } = withOffenders(5, [1, 4], true);
    const rows = [
      { seq: 1, update: GARBAGE },
      ...tail.map((r, i) => ({ seq: 2 + 2 * i, update: r.update })),
      { seq: 50, update: new Uint8Array(32).fill(0xff) },
    ];
    rows.splice(3, 0, { seq: 5, update: new Uint8Array(0) });

    const result = merge(base, rows);

    expect(result.corrupt).toEqual([1, 4, 5, 10, 50]);
    expect(textsOf(result.update)).toEqual(texts);
  });

  it('AC3: a row that applies alone but fails after the rows before it', () => {
    const { doc, rows } = board(6);
    const index = 3;
    const context = rows.slice(0, index).map((r) => r.update);
    // Alone it waits on its client's earlier structs (pending), so it applies.
    const bad = [...corruptions((rows[index] as Row).update)].find(
      (bytes) => parses(bytes) && appliesAfter([], bytes) && !appliesAfter(context, bytes),
    );
    if (!bad) throw new Error('no context-only corruption found');
    const tail = rows.map((r, i) => (i === index ? { ...r, update: bad } : r));

    const result = merge([], tail);

    expect(result.corrupt).toEqual([index + 1]);
    expect(applies(result.update)).toBe(true);
    // The rows before it integrate; the ones after wait on it as pending structs (AC5).
    expect(textsOf(result.update)).toEqual(noteTexts(doc).slice(0, index));
    expect(covers(result.update, Y.mergeUpdates(context))).toBe(true);
  });

  it('AC3: rows that do not parse are found by a parse each, not by bisecting merges', () => {
    // One client per row, so a skipped row leaves no gap.
    const tail = Array.from({ length: 16 }, (_, i) => ({
      seq: i + 1,
      update: i % 5 === 1 ? GARBAGE : (board(1, `c${i}-`).rows[0] as Row).update,
    }));
    vi.clearAllMocks();

    const result = merge([], tail);

    expect(result.corrupt).toEqual([2, 7, 12]);
    // The one-pass merge, the base check, and the merge of the rows that parse.
    expect(vi.mocked(Y.mergeUpdates)).toHaveBeenCalledTimes(3);
    expect(textsOf(result.update)).toHaveLength(13);
  });

  it('AC3: a clean merge costs one merge and one apply, with no per-row parse', () => {
    const { doc, rows } = board(20);
    const base = [Y.mergeUpdates(rows.slice(0, 10).map((r) => r.update))];
    vi.clearAllMocks();

    const result = merge(base, rows.slice(10));

    expect(vi.mocked(Y.mergeUpdates)).toHaveBeenCalledOnce();
    expect(vi.mocked(Y.applyUpdate)).toHaveBeenCalledOnce();
    expect(vi.mocked(Y.decodeUpdate)).not.toHaveBeenCalled();
    expect(textsOf(result.update)).toEqual(noteTexts(doc));
  });

  it('AC4: a snapshot that parses but does not apply is reported, with or without a tail', () => {
    const { doc, rows } = board(4);
    const state = Y.encodeStateAsUpdate(doc);
    const snapshot = Y.mergeUpdates([state, unappliableNote(state, 'bad')]);

    expect(mergeSkippingCorrupt([snapshot], [])).toBeNull();
    expect(mergeSkippingCorrupt([snapshot], rows)).toBeNull();
    expect(mergeSkippingCorrupt([snapshot], [{ seq: 9, update: GARBAGE }])).toBeNull();
  });
});

describe('mergeSkippingCorrupt when a merge of rows that parse throws (#145)', () => {
  /** Makes `mergeUpdates` throw whenever its inputs include one of `poison`. */
  function poisonMerges(poison: Uint8Array[]) {
    vi.mocked(Y.mergeUpdates).mockImplementation((inputs) => {
      if (inputs.some((u) => poison.includes(u))) throw new Error('merge failed');
      return realMerge(inputs);
    });
  }

  for (const [where, at] of [
    ['one row', [2]],
    ['two rows', [0, 4]],
  ] as [string, number[]][]) {
    it(`AC2: skips ${where} whose merge throws`, () => {
      const { doc, rows } = board(5);
      const extra = at.map((i) => board(1, `poison${i}`).rows[0] as Row);
      const tail: Row[] = [...rows];
      for (const [k, i] of at.entries()) tail.splice(i, 0, extra[k] as Row);
      const numbered = tail.map((r, i) => ({ seq: i + 1, update: r.update }));
      poisonMerges(extra.map((r) => r.update));

      const result = merge([], numbered);

      expect(result.corrupt).toEqual(at.map((i) => i + 1));
      expect(textsOf(result.update)).toEqual(noteTexts(doc));
    });
  }

  it('blames the later row when an earlier one fails only once that later row is present', () => {
    // No real pair was found (#145 review), so the merge fails only with both X and Y in it.
    const rows = Array.from({ length: 5 }, (_, i) => board(1, `c${i}-`).rows[0] as Row);
    const [x, y] = [rows[1] as Row, rows[3] as Row];
    vi.mocked(Y.mergeUpdates).mockImplementation((inputs) => {
      if (inputs.includes(x.update) && inputs.includes(y.update)) throw new Error('merge failed');
      return realMerge(inputs);
    });

    const result = merge(
      [],
      rows.map((r, i) => ({ seq: i + 1, update: r.update })),
    );

    // Y is reported and left out; X is kept, folded into the state.
    expect(result.corrupt).toEqual([4]);
    expect(covers(result.update, x.update)).toBe(true);
    expect(covers(result.update, y.update)).toBe(false);
  });

  it('AC3: k offenders cost one check plus a bisection each, merging one kept state with the rest', () => {
    const n = 32;
    const offenders = [3, 11, 20, 29];
    const tail = Array.from({ length: n }, (_, i) => ({
      seq: i + 1,
      update: (board(1, `c${i}-`).rows[0] as Row).update,
    }));
    // Rows that parse but whose merge throws, so they reach the bisection.
    const poison = new Set(offenders.map((i) => (tail[i] as Row).update));
    vi.mocked(Y.mergeUpdates).mockImplementation((inputs) => {
      if (inputs.some((u) => poison.has(u))) throw new Error('merge failed');
      return realMerge(inputs);
    });
    vi.clearAllMocks();

    const result = merge([], tail);

    expect(result.corrupt).toEqual(offenders.map((i) => i + 1));
    const calls = vi.mocked(Y.mergeUpdates).mock.calls;
    // The one-pass merge and the base check, then per offender one check of every
    // remaining row and at most ceil(log2(rows)) bisection steps, then the final merge.
    const k = offenders.length;
    expect(calls.length).toBeLessThanOrEqual(2 + k * (1 + Math.ceil(Math.log2(n))) + 1);
    // Each merge after the base check takes one kept state and rows not yet checked, so the
    // final one is the kept state and the rows after the last offender.
    const last = offenders.at(-1) as number;
    expect(calls.at(-1)?.[0]).toHaveLength(1 + (n - 1 - last));
    for (const [inputs] of calls.slice(2)) expect(inputs.length).toBeLessThanOrEqual(1 + n);
    const firstOffender = offenders[0] as number;
    const afterFirst = calls.slice(2 + 1 + Math.ceil(Math.log2(n)));
    for (const [inputs] of afterFirst) expect(inputs.length).toBeLessThanOrEqual(n - firstOffender);
    expect(textsOf(result.update)).toHaveLength(n - k);
  });

  it('AC4: a snapshot whose merge throws is reported', () => {
    const snapshot = Y.encodeStateAsUpdate(board(2).doc);
    poisonMerges([snapshot]);

    expect(mergeSkippingCorrupt([snapshot], board(1).rows)).toBeNull();
  });
});

describe('rows that apply only partially (pending structs) are kept (#145)', () => {
  it('AC5: a row after a skipped row of its client stays, and integrates once the gap is filled', () => {
    const { doc, rows } = board(4);
    const tail = rows.map((r, i) => (i === 1 ? { ...r, update: GARBAGE } : r));

    const result = merge([], tail);

    expect(result.corrupt).toEqual([2]);
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, result.update);
    expect(loaded.store.pendingStructs).not.toBeNull();
    expect(noteTexts(loaded)).toEqual(['n0']);
    // The missing row arrives (a client that still holds it sends it on sync).
    Y.applyUpdate(loaded, (rows[1] as Row).update);
    expect(noteTexts(loaded)).toEqual(noteTexts(doc));
  });

  it("AC5: a row whose dependencies aren't in the store at all stays in the result", () => {
    const { rows } = board(3, 'other');
    const own = board(2);
    // Only the other client's last row: its structs wait on rows the store never got.
    const orphan = { seq: 3, update: (rows[2] as Row).update };

    const result = merge([], [...own.rows, orphan]);

    expect(result.corrupt).toEqual([]);
    expect(covers(result.update, orphan.update)).toBe(true);
    expect(textsOf(result.update)).toEqual(noteTexts(own.doc));
  });
});

describe('pending content a snapshot held is dropped only when the rest applies (#215)', () => {
  it('rebuilds nothing when the snapshot holds no pending content', () => {
    const s1 = merge([], board(2).rows).update;
    vi.clearAllMocks();

    const result = merge([s1], [{ seq: 3, update: bogusStruct() }]);

    expect(covers(result.update, bogusStruct())).toBe(true);
    // Only the policy's rebuild uses docs with gc off.
    expect(vi.mocked(Y.applyUpdate).mock.calls.some(([doc]) => !doc.gc)).toBe(false);
  });

  it('keeps the merged state as it is when rebuilding it throws', () => {
    const s1 = merge([], [...board(2).rows, { seq: 3, update: bogusStruct() }]).update;
    const tail = [{ seq: 4, update: (board(1, 'other').rows[0] as Row).update }];
    // Only the policy's rebuild uses docs with gc off.
    vi.mocked(Y.applyUpdate).mockImplementation((doc, update, origin) => {
      if (!doc.gc) throw new Error('rebuild failed');
      realApply(doc, update, origin);
    });

    const result = merge([s1], tail);

    expect(result.corrupt).toEqual([]);
    expect(result.update).toEqual(realMerge([s1, ...tail.map((r) => r.update)]));
    expect(covers(result.update, bogusStruct())).toBe(true);
  });
});

/**
 * Seeded generator: a two-client board (notes created, a prop replaced, text edited, a
 * note deleted), snapshotted after 0–3 rows, with 1–3 tail rows corrupted. Even cases
 * flip or replace 1–2 random bytes; odd cases take one of 100 sampled single-byte
 * corruptions that parses and, where one does, fails to apply after the rows before it.
 */
describe('mergeSkippingCorrupt over generated corrupt rows (#145)', () => {
  /** One board op per row, from alternating clients. */
  function op(doc: Y.Doc, i: number): void {
    const objects = doc.getMap<Y.Map<unknown>>('objects');
    if (i === 9) objects.delete('k0');
    else if (i >= 2 && i % 4 === 2) objects.get(`k${i - 1}`)?.set('x', i);
    else if (i >= 2 && i % 4 === 3)
      (objects.get(`k${i - 3}`)?.get('text') as Y.Text).insert(1, `e${i}`);
    else addFixedNote(doc, `k${i}`, `t${i}`);
  }

  it('AC7: every result applies, covers every row it keeps, and reports only modified rows', () => {
    let seed = 145;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const pick = (n: number) => Math.floor(random() * n);
    const counts = { parseSkips: 0, applySkips: 0 };
    for (let c = 0; c < 400; c++) {
      // The yjs spies would otherwise hold every call's arguments.
      vi.clearAllMocks();
      const docs = [new Y.Doc(), new Y.Doc()];
      docs.forEach((d, i) => (d.clientID = 1 + i + 2 * c));
      const updates: Uint8Array[] = [];
      for (let i = 0; i < 10; i++) {
        const from = docs[i % 2] as Y.Doc;
        const before = Y.encodeStateVector(from);
        op(from, i);
        const update = Y.encodeStateAsUpdate(from, before);
        Y.applyUpdate(docs[(i + 1) % 2] as Y.Doc, update);
        updates.push(update);
      }
      const snapshotRows = pick(4);
      const base = snapshotRows > 0 ? [Y.mergeUpdates(updates.slice(0, snapshotRows))] : [];
      const tail = updates.slice(snapshotRows).map((update, i) => ({ seq: i + 1, update }));
      const modified = new Set<number>();
      for (let k = 1 + pick(3); k > 0; k--) {
        const row = tail[pick(tail.length)] as Row;
        let bytes: Uint8Array = row.update.slice();
        if (c % 2 === 0) {
          for (let f = 1 + pick(2); f > 0; f--) {
            const at = pick(bytes.length);
            bytes[at] = random() < 0.5 ? (bytes[at] as number) ^ (1 << pick(8)) : pick(256);
          }
        } else {
          const before = [Y.mergeUpdates(updates.slice(0, snapshotRows + row.seq - 1))];
          const all = [...corruptions(row.update)];
          const parsing = Array.from(
            { length: 100 },
            () => all[pick(all.length)] as Uint8Array,
          ).filter(parses);
          const failing = parsing.filter((u) => !appliesAfter(before, u));
          const from = failing.length > 0 ? failing : parsing;
          bytes = from[pick(from.length)] as Uint8Array;
        }
        row.update = bytes;
        modified.add(row.seq);
      }

      const result = merge(base, tail);

      expect(applies(result.update)).toBe(true);
      for (const seq of result.corrupt) expect(modified).toContain(seq);
      for (const row of tail) {
        if (result.corrupt.includes(row.seq)) {
          if (parses(row.update)) counts.applySkips += 1;
          else counts.parseSkips += 1;
        } else {
          expect(covers(result.update, row.update)).toBe(true);
        }
      }
      if (base[0]) expect(covers(result.update, base[0])).toBe(true);
    }
    // The generator reaches both kinds of skip, not only rows that don't parse.
    expect(counts.parseSkips).toBeGreaterThan(100);
    expect(counts.applySkips).toBeGreaterThan(30);
  }, 30_000);
});
