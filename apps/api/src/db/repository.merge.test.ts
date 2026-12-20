import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { covers, mergeSkippingCorrupt } from './merge';

vi.mock('yjs', async (importOriginal) => {
  const yjs = await importOriginal<typeof import('yjs')>();
  return { ...yjs, decodeUpdate: vi.fn(yjs.decodeUpdate), mergeUpdates: vi.fn(yjs.mergeUpdates) };
});

const decodeCalls = () => vi.mocked(Y.decodeUpdate).mock.calls.length;

/** A doc's updates, one per edit, and the doc itself. */
function edits(count: number, name = 'text') {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => updates.push(u));
  for (let i = 0; i < count; i++) doc.getText(name).insert(i, String(i % 10));
  return { doc, updates };
}

const CORRUPT = {
  ff: new Uint8Array(32).fill(0xff),
  garbage: new Uint8Array([0xde, 0xad, 0xbe]),
  empty: new Uint8Array(0),
};

const rows = (updates: Uint8Array[], firstSeq = 1) =>
  updates.map((update, i) => ({ seq: firstSeq + i, update }));

/** The merged result as text; throws if it doesn't parse, so corrupt bytes can't pass. */
function textOf(update: Uint8Array, name = 'text'): string {
  Y.decodeUpdate(update);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc.getText(name).toString();
}

/** The merge result, failing the test if the snapshot was reported corrupt. */
function merge(...args: Parameters<typeof mergeSkippingCorrupt>) {
  const result = mergeSkippingCorrupt(...args);
  if (!result) throw new Error('snapshot reported corrupt');
  return result;
}

afterEach(() => vi.clearAllMocks());

describe('yjs merge behaviour mergeSkippingCorrupt relies on', () => {
  it.each(Object.entries(CORRUPT))(
    'returns a lone input unread, even %s bytes, so a lone row needs its own check',
    (_, bytes) => {
      expect(Y.mergeUpdates([bytes])).toBe(bytes);
      expect(() => Y.decodeUpdate(bytes)).toThrow();
    },
  );

  it.each(Object.entries(CORRUPT))(
    'throws on %s bytes among two or more inputs, wherever they sit',
    (_, bytes) => {
      const { updates } = edits(2);
      const [a, b] = updates as [Uint8Array, Uint8Array];
      for (const inputs of [
        [bytes, a],
        [a, bytes],
        [a, bytes, b],
      ]) {
        expect(() => Y.mergeUpdates(inputs)).toThrow();
      }
    },
  );
});

describe('mergeSkippingCorrupt', () => {
  it.each(Object.entries(CORRUPT))(
    'no snapshot and one %s row: reports it and returns an empty doc',
    (_, bytes) => {
      const result = merge([], [{ seq: 7, update: bytes }]);

      expect(result.corrupt).toEqual([7]);
      expect(textOf(result.update)).toBe('');
    },
  );

  it.each(Object.entries(CORRUPT))(
    'a snapshot and one %s row: reports it and returns the snapshot',
    (_, bytes) => {
      const { doc } = edits(5);
      const snapshot = Y.encodeStateAsUpdate(doc);

      const result = merge([snapshot], [{ seq: 9, update: bytes }]);

      expect(result.corrupt).toEqual([9]);
      expect(textOf(result.update)).toBe(doc.getText('text').toString());
    },
  );

  it('no snapshot and one valid row: returns it after a single parse', () => {
    const { updates } = edits(1);
    const [only] = updates as [Uint8Array];

    const result = merge([], [{ seq: 1, update: only }]);

    expect(result).toEqual({ update: only, corrupt: [], expired: false });
    expect(decodeCalls()).toBe(1);
  });

  it('a snapshot with no tail returns the snapshot after a single parse (#143)', () => {
    const snapshot = Y.encodeStateAsUpdate(edits(3).doc);

    expect(mergeSkippingCorrupt([snapshot], [])).toEqual({
      update: snapshot,
      corrupt: [],
      expired: false,
    });
    expect(decodeCalls()).toBe(1);
  });

  it('nothing at all gives an empty doc', () => {
    const result = merge([], []);

    expect(result.corrupt).toEqual([]);
    expect(textOf(result.update)).toBe('');
  });

  it.each([
    ['without a snapshot', false],
    ['with a snapshot', true],
  ])('clean rows %s merge in one pass, with no per-row parse', (_, withSnapshot) => {
    const { doc, updates } = edits(20);
    const base = withSnapshot ? [Y.mergeUpdates(updates.slice(0, 10))] : [];
    const tail = withSnapshot ? updates.slice(10) : updates;
    vi.clearAllMocks();

    const result = merge(base, rows(tail));

    expect(decodeCalls()).toBe(0);
    expect(vi.mocked(Y.mergeUpdates)).toHaveBeenCalledOnce();
    expect(result.corrupt).toEqual([]);
    expect(textOf(result.update)).toBe(doc.getText('text').toString());
  });

  it.each([
    ['without a snapshot', false],
    ['with a snapshot', true],
  ])('skips corrupt rows at the start, middle and end %s, keeping the rest', (_, withSnapshot) => {
    const { doc, updates } = edits(6);
    const base = withSnapshot ? [Y.mergeUpdates(updates.slice(0, 2))] : [];
    const valid = withSnapshot ? updates.slice(2) : updates;
    const half = valid.length / 2;
    const tail = rows([
      CORRUPT.ff,
      ...valid.slice(0, half),
      CORRUPT.garbage,
      ...valid.slice(half),
      CORRUPT.empty,
    ]);

    const result = merge(base, tail);

    expect(result.corrupt).toEqual([1, half + 2, valid.length + 3]);
    expect(textOf(result.update)).toBe(doc.getText('text').toString());
  });

  it('two rows, one corrupt, and no snapshot: keeps the valid one', () => {
    const { doc, updates } = edits(1);

    const result = merge([], rows([CORRUPT.garbage, updates[0] as Uint8Array], 3));

    expect(result.corrupt).toEqual([3]);
    expect(textOf(result.update)).toBe(doc.getText('text').toString());
  });
});

/** Corrupt snapshots (#143): random, truncated and zero-length bytes. */
function corruptSnapshots(): [string, Uint8Array][] {
  const real = Y.encodeStateAsUpdate(edits(8).doc);
  return [
    ...Object.entries(CORRUPT),
    ['truncated by one byte', real.slice(0, -1)],
    ['truncated to half', real.slice(0, Math.floor(real.length / 2))],
    ['cut to its first byte', real.slice(0, 1)],
  ];
}

describe('mergeSkippingCorrupt with a corrupt snapshot (#143)', () => {
  it.each(corruptSnapshots())('%s: reports it with no tail', (_, snapshot) => {
    expect(mergeSkippingCorrupt([snapshot], [])).toBeNull();
  });

  it.each(corruptSnapshots())('%s: reports it ahead of valid and corrupt rows', (_, snapshot) => {
    const { updates } = edits(4, 'other');
    for (const tail of [
      rows(updates.slice(0, 1)),
      rows(updates),
      rows([CORRUPT.garbage]),
      rows([updates[0] as Uint8Array, CORRUPT.ff, updates[1] as Uint8Array]),
    ]) {
      expect(mergeSkippingCorrupt([snapshot], tail)).toBeNull();
    }
  });

  /** Seeded generator: random byte strings, and real snapshots with bytes flipped or cut. */
  it('agrees with Y.decodeUpdate on 400 generated snapshots, with 0–3 tail rows', () => {
    let seed = 143;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const real = Y.encodeStateAsUpdate(edits(12).doc);
    const { updates } = edits(3, 'other');
    let rejected = 0;
    for (let i = 0; i < 400; i++) {
      let snapshot: Uint8Array;
      const shape = i % 3;
      if (shape === 0) {
        snapshot = Uint8Array.from({ length: Math.floor(random() * 40) }, () => random() * 256);
      } else if (shape === 1) {
        snapshot = real.slice();
        snapshot[Math.floor(random() * real.length)] = Math.floor(random() * 256);
      } else {
        snapshot = real.slice(0, Math.floor(random() * real.length));
      }
      const tail = rows(updates.slice(0, i % 4));
      let decodes = true;
      try {
        Y.decodeUpdate(snapshot);
      } catch {
        decodes = false;
      }
      const result = mergeSkippingCorrupt([snapshot], tail);
      expect(result === null).toBe(!decodes);
      if (!decodes) rejected += 1;
    }
    expect(rejected).toBeGreaterThan(100);
  });
});

describe('covers (#143)', () => {
  it('a later generation covers the one it was merged from', () => {
    const { updates } = edits(10);
    const earlier = Y.mergeUpdates(updates.slice(0, 4));
    const later = Y.mergeUpdates([earlier, ...updates.slice(4)]);

    expect(covers(later, earlier)).toBe(true);
    expect(covers(earlier, earlier)).toBe(true);
    expect(covers(later, Y.mergeUpdates([]))).toBe(true);
  });

  it('counts rows that continue a client from before them (#143)', () => {
    const { updates } = edits(10);
    // Rows alone: every client starts past clock 0, which a state vector would count as 0.
    const rows = Y.mergeUpdates(updates.slice(5));

    expect(covers(Y.mergeUpdates([]), rows)).toBe(false);
    expect(covers(Y.mergeUpdates(updates.slice(0, 7)), rows)).toBe(false);
    expect(covers(Y.mergeUpdates(updates), rows)).toBe(true);
  });

  it('a snapshot that parses but lost content does not cover its previous generation', () => {
    const { updates } = edits(10);
    const other = edits(2, 'other').updates;
    const previous = Y.mergeUpdates([...updates.slice(0, 6), ...other]);

    // Empty, an older generation, and one client missing entirely: all parse.
    expect(covers(Y.mergeUpdates([]), previous)).toBe(false);
    expect(covers(Y.mergeUpdates(updates.slice(0, 3)), previous)).toBe(false);
    expect(covers(Y.mergeUpdates(updates), previous)).toBe(false);
  });

  it("the review probe: a generation that lacks a later row's deletion does not cover it (#211)", () => {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => updates.push(u));
    const map = doc.getMap('o');
    map.set('a', 1);
    map.set('b', 2);
    const prev = Y.mergeUpdates(updates);
    map.delete('a');
    const row = updates.at(-1) as Uint8Array;
    // The row holds deletions only: no struct, so the struct measures alone see nothing missing.
    expect(Y.decodeUpdate(row).structs).toHaveLength(0);

    expect(covers(prev, Y.mergeUpdates([prev, row]))).toBe(false);
    expect(covers(prev, row)).toBe(false);
    expect(covers(Y.mergeUpdates([prev, row]), prev)).toBe(true);
    expect(covers(Y.mergeUpdates([row, prev]), Y.mergeUpdates([prev, row]))).toBe(true);
  });
});
