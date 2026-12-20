import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { clientsOf, contentOf, isEmpty, minus, union, type Content, type Ranges } from './ranges';
import { addNote } from '../test/board';

const ranges = (entries: [number, [number, number][]][]): Ranges => new Map(entries);
const content = (structs: Ranges, deletes: Ranges = new Map()): Content => ({ structs, deletes });

describe('exact clock ranges (#215)', () => {
  // a, b, and what a holds that b doesn't.
  const CASES: [string, [number, number][], [number, number][], [number, number][]][] = [
    ['equal', [[0, 4]], [[0, 4]], []],
    ['inside a larger one', [[2, 3]], [[0, 9]], []],
    [
      'across two adjacent ones',
      [[2, 6]],
      [
        [2, 4],
        [4, 6],
      ],
      [],
    ],
    [
      'across a gap',
      [[2, 7]],
      [
        [2, 4],
        [5, 7],
      ],
      [[4, 5]],
    ],
    ['past the end', [[2, 6]], [[2, 4]], [[4, 6]]],
    ['starting before', [[0, 4]], [[2, 4]], [[0, 2]]],
    ['nothing held', [[3, 5]], [], [[3, 5]]],
    [
      'several pieces left',
      [[0, 10]],
      [
        [1, 2],
        [4, 6],
      ],
      [
        [0, 1],
        [2, 4],
        [6, 10],
      ],
    ],
  ];

  it.each(CASES)('minus: %s', (_, a, b, left) => {
    const result = minus(content(ranges([[7, a]])), content(ranges([[7, b]])));
    expect(result.structs).toEqual(left.length > 0 ? ranges([[7, left]]) : new Map());
    expect(isEmpty(result)).toBe(left.length === 0);
  });

  it("another client's ranges hold nothing", () => {
    const result = minus(content(ranges([[7, [[0, 2]]]])), content(ranges([[8, [[0, 9]]]])));
    expect(result.structs).toEqual(ranges([[7, [[0, 2]]]]));
  });

  it('union joins overlapping and adjacent ranges, structs and deletions apart', () => {
    const joined = union([
      content(ranges([[7, [[4, 6]]]]), ranges([[9, [[0, 1]]]])),
      content(
        ranges([
          [
            7,
            [
              [0, 2],
              [2, 5],
            ],
          ],
        ]),
      ),
    ]);
    expect(joined).toEqual(content(ranges([[7, [[0, 6]]]]), ranges([[9, [[0, 1]]]])));
    expect(clientsOf(joined)).toEqual(new Set([7, 9]));
  });

  it('contentOf leaves out the Skip a gap leaves, and lists deletions', () => {
    const doc = new Y.Doc();
    doc.clientID = 5;
    const rows: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => rows.push(u));
    for (let i = 0; i < 3; i++) addNote(doc, `n${i}`);
    const [first, second, third] = rows.map(contentOf) as [Content, Content, Content];
    const gapped = Y.mergeUpdates([rows[0] as Uint8Array, rows[2] as Uint8Array]);
    expect(Y.decodeUpdate(gapped).structs.some((s) => s instanceof Y.Skip)).toBe(true);

    const held = contentOf(gapped);

    expect(held.structs).toEqual(union([first, third]).structs);
    expect(isEmpty(minus(second, held))).toBe(false);
    // A deletion-only update: client 3's clocks 1 and 2.
    expect(contentOf(new Uint8Array([0, 1, 3, 1, 1, 2]))).toEqual(
      content(new Map(), ranges([[3, [[1, 3]]]])),
    );
  });
});
