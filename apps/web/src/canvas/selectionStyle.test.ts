import { BoardDocError, createObject, getObject, type NewBoardObject } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  arrowheadState,
  canDash,
  dashedState,
  ellipseState,
  FONT_SIZES,
  hasFontSize,
  isArrowSelection,
  isShapeSelection,
  setDashed,
  setEndArrowhead,
  paletteFor,
  setColor,
  setFontSize,
  sharedColor,
  sharedFontSizeStep,
} from './selectionStyle';

const sticky = (extra: Partial<NewBoardObject> = {}) =>
  ({
    type: 'sticky',
    x: 0,
    y: 0,
    w: 200,
    h: 200,
    rotation: 0,
    text: '',
    color: 'butter',
    fontSize: 16,
    ...extra,
  }) as NewBoardObject;

const text = (extra: Partial<NewBoardObject> = {}) =>
  ({
    type: 'text',
    x: 0,
    y: 0,
    w: 100,
    h: 40,
    rotation: 0,
    text: 'hi',
    color: 'ink',
    fontSize: 16,
    ...extra,
  }) as NewBoardObject;

const rect = (extra: Partial<NewBoardObject> = {}) =>
  ({
    type: 'rect',
    x: 0,
    y: 0,
    w: 100,
    h: 60,
    rotation: 0,
    text: '',
    color: 'ink',
    dashed: false,
    ...extra,
  }) as NewBoardObject;

function board(...inputs: NewBoardObject[]) {
  const doc = new Y.Doc();
  const ids = inputs.map((input) => createObject(doc, input));
  const read = () => ids.map((id) => getObject(doc, id));
  let transactions = 0;
  doc.on('afterTransaction', () => transactions++);
  return { doc, ids, read, transactions: () => transactions };
}

describe('paletteFor', () => {
  it('offers sticky colors for notes and inks for everything else', () => {
    const notes = board(sticky(), sticky())
      .read()
      .flatMap((o) => o ?? []);
    expect(paletteFor(notes)).toEqual({
      kind: 'note',
      colors: ['butter', 'peach', 'sage', 'sky'],
    });
    const inks = board(text(), rect())
      .read()
      .flatMap((o) => o ?? []);
    expect(paletteFor(inks)).toEqual({ kind: 'ink', colors: ['ink', 'clay', 'sage', 'blue'] });
  });

  it('offers nothing for a mixed or empty selection', () => {
    const mixed = board(sticky(), rect())
      .read()
      .flatMap((o) => o ?? []);
    expect(paletteFor(mixed)).toBeNull();
    expect(paletteFor([])).toBeNull();
  });
});

describe('shared style', () => {
  it('reports the color and size step only when every object agrees', () => {
    const same = board(sticky({ color: 'sage' }), sticky({ color: 'sage', fontSize: 16 }))
      .read()
      .flatMap((o) => o ?? []);
    expect(sharedColor(same)).toBe('sage');
    expect(sharedFontSizeStep(same)).toBe('m');

    const differ = board(sticky({ color: 'sage', fontSize: 14 }), sticky({ fontSize: 24 }))
      .read()
      .flatMap((o) => o ?? []);
    expect(sharedColor(differ)).toBeNull();
    expect(sharedFontSizeStep(differ)).toBeNull();

    const offStep = board(text({ fontSize: 30 }))
      .read()
      .flatMap((o) => o ?? []);
    expect(sharedFontSizeStep(offStep)).toBeNull();
  });

  it('sizes only selections made entirely of notes and text', () => {
    const sizable = board(sticky(), text())
      .read()
      .flatMap((o) => o ?? []);
    expect(hasFontSize(sizable)).toBe(true);
    const withShape = board(sticky(), rect())
      .read()
      .flatMap((o) => o ?? []);
    expect(hasFontSize(withShape)).toBe(false);
    expect(hasFontSize([])).toBe(false);
  });
});

describe('setColor and setFontSize', () => {
  it('recolor every selected object in one transaction', () => {
    const { doc, ids, read, transactions } = board(sticky(), sticky({ color: 'sky' }), sticky());
    setColor(doc, ids.slice(0, 2), 'peach');
    expect(transactions()).toBe(1);
    expect(read().map((o) => o?.color)).toEqual(['peach', 'peach', 'butter']);
  });

  it('resize the text of every selected object in one transaction', () => {
    const { doc, ids, read, transactions } = board(sticky(), text({ fontSize: 14 }));
    setFontSize(doc, ids, 'l');
    expect(transactions()).toBe(1);
    expect(read().map((o) => (o && 'fontSize' in o ? o.fontSize : null))).toEqual([
      FONT_SIZES.l,
      FONT_SIZES.l,
    ]);
  });

  it('refuses a color the object type does not take, leaving the doc untouched', () => {
    const { doc, ids, read, transactions } = board(sticky(), rect());
    expect(() => setColor(doc, ids, 'clay')).toThrow(BoardDocError);
    expect(transactions()).toBe(0);
    expect(read().map((o) => o?.color)).toEqual(['butter', 'ink']);
  });
});

const arrow = (extra: Partial<NewBoardObject> = {}) =>
  ({
    type: 'arrow',
    x: 0,
    y: 0,
    rotation: 0,
    points: [0, 0, 100, 0],
    color: 'ink',
    dashed: false,
    startArrowhead: false,
    endArrowhead: true,
    ...extra,
  }) as NewBoardObject;

const objectsOf = (...inputs: NewBoardObject[]) =>
  board(...inputs)
    .read()
    .flatMap((o) => o ?? []);

describe('shape toggles', () => {
  it('dash only selections of shapes, lines and arrows', () => {
    expect(canDash(objectsOf(rect(), arrow(), rect({ type: 'ellipse' })))).toBe(true);
    expect(canDash(objectsOf(rect(), text()))).toBe(false);
    expect(canDash([])).toBe(false);
  });

  it('report dashed, ellipse and arrowhead as on, off or mixed', () => {
    expect(dashedState(objectsOf(rect({ dashed: true }), arrow({ dashed: true })))).toBe(true);
    expect(dashedState(objectsOf(rect(), arrow()))).toBe(false);
    expect(dashedState(objectsOf(rect({ dashed: true }), arrow()))).toBe('mixed');
    expect(ellipseState(objectsOf(rect({ type: 'ellipse' })))).toBe(true);
    expect(ellipseState(objectsOf(rect(), rect({ type: 'ellipse' })))).toBe('mixed');
    expect(arrowheadState(objectsOf(arrow(), arrow({ endArrowhead: false })))).toBe('mixed');
    expect(arrowheadState(objectsOf(arrow({ endArrowhead: false })))).toBe(false);
  });

  it('offer the ellipse switch for box shapes and the arrowhead for arrows only', () => {
    expect(isShapeSelection(objectsOf(rect(), rect({ type: 'ellipse' })))).toBe(true);
    expect(isShapeSelection(objectsOf(rect(), arrow()))).toBe(false);
    expect(isArrowSelection(objectsOf(arrow(), arrow()))).toBe(true);
    expect(isArrowSelection(objectsOf(arrow(), rect()))).toBe(false);
    expect(isShapeSelection([])).toBe(false);
    expect(isArrowSelection([])).toBe(false);
  });

  it('set dashed and the arrowhead on every listed object in one transaction', () => {
    const { doc, ids, read, transactions } = board(rect(), arrow());
    setDashed(doc, ids, true);
    expect(transactions()).toBe(1);
    expect(read().map((o) => o && 'dashed' in o && o.dashed)).toEqual([true, true]);
    setEndArrowhead(doc, ids.slice(1), false);
    expect(read()[1]).toMatchObject({ endArrowhead: false });
  });
});
