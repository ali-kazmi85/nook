import { getObjectsSorted, LOCAL_ORIGIN } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createNote, newNote, NOTE_MAX_TILT, NOTE_SIZE } from './sticky';

describe('newNote', () => {
  it('is an empty 200×200 butter note at 16px, centred on the point', () => {
    expect(newNote({ x: 300, y: 400 }, () => 0.5)).toEqual({
      type: 'sticky',
      x: 200,
      y: 300,
      w: NOTE_SIZE,
      h: NOTE_SIZE,
      rotation: 0,
      text: '',
      color: 'butter',
      fontSize: 16,
    });
    expect(NOTE_SIZE).toBe(200);
  });

  it('tilts by at most ±2°', () => {
    expect(newNote({ x: 0, y: 0 }, () => 0).rotation).toBe(-NOTE_MAX_TILT);
    expect(newNote({ x: 0, y: 0 }, () => 0.999999).rotation).toBeCloseTo(NOTE_MAX_TILT, 4);
    expect(NOTE_MAX_TILT).toBe(2);
    for (let i = 0; i < 50; i++) {
      expect(Math.abs(newNote({ x: 0, y: 0 }).rotation)).toBeLessThanOrEqual(NOTE_MAX_TILT);
    }
  });
});

describe('createNote', () => {
  it('adds the note to the doc with LOCAL_ORIGIN', () => {
    const doc = new Y.Doc();
    const origins: unknown[] = [];
    doc.on('afterTransaction', (transaction) => origins.push(transaction.origin));
    const id = createNote(doc, { x: 100, y: 100 });
    expect(getObjectsSorted(doc)).toMatchObject([{ id, type: 'sticky', x: 0, y: 0, text: '' }]);
    expect(origins).toEqual([LOCAL_ORIGIN]);
  });
});
