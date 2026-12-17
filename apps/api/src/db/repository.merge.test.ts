import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { mergeSkippingCorrupt } from './repository';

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
      const result = mergeSkippingCorrupt([], [{ seq: 7, update: bytes }]);

      expect(result.corrupt).toEqual([7]);
      expect(textOf(result.update)).toBe('');
    },
  );

  it.each(Object.entries(CORRUPT))(
    'a snapshot and one %s row: reports it and returns the snapshot',
    (_, bytes) => {
      const { doc } = edits(5);
      const snapshot = Y.encodeStateAsUpdate(doc);

      const result = mergeSkippingCorrupt([snapshot], [{ seq: 9, update: bytes }]);

      expect(result.corrupt).toEqual([9]);
      expect(textOf(result.update)).toBe(doc.getText('text').toString());
    },
  );

  it('no snapshot and one valid row: returns it after a single parse', () => {
    const { updates } = edits(1);
    const [only] = updates as [Uint8Array];

    const result = mergeSkippingCorrupt([], [{ seq: 1, update: only }]);

    expect(result).toEqual({ update: only, corrupt: [] });
    expect(decodeCalls()).toBe(1);
  });

  it('a snapshot with no tail returns the snapshot without parsing it again', () => {
    const snapshot = Y.encodeStateAsUpdate(edits(3).doc);

    expect(mergeSkippingCorrupt([snapshot], [])).toEqual({ update: snapshot, corrupt: [] });
    expect(decodeCalls()).toBe(0);
  });

  it('nothing at all gives an empty doc', () => {
    const result = mergeSkippingCorrupt([], []);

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

    const result = mergeSkippingCorrupt(base, rows(tail));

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

    const result = mergeSkippingCorrupt(base, tail);

    expect(result.corrupt).toEqual([1, half + 2, valid.length + 3]);
    expect(textOf(result.update)).toBe(doc.getText('text').toString());
  });

  it('two rows, one corrupt, and no snapshot: keeps the valid one', () => {
    const { doc, updates } = edits(1);

    const result = mergeSkippingCorrupt([], rows([CORRUPT.garbage, updates[0] as Uint8Array], 3));

    expect(result.corrupt).toEqual([3]);
    expect(textOf(result.update)).toBe(doc.getText('text').toString());
  });
});
