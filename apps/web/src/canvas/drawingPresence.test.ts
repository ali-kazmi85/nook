import {
  MAX_PRESENCE_STATE_BYTES,
  MAX_STROKE_POINTS,
  participantColors,
  type Drawing,
} from '@nook/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import * as Y from 'yjs';
import { createRemoteDrawingStore, drawingForPresence, remoteDrawings } from './drawingPresence';

const drawing: Drawing = { points: [0, 0, 10, 5], color: 'clay', width: 3 };

const open: Awareness[] = [];
function participant(): Awareness {
  const awareness = new Awareness(new Y.Doc());
  open.push(awareness);
  return awareness;
}
afterEach(() => {
  for (const awareness of open.splice(0)) awareness.destroy();
});

/** Sends `from`'s own state to `to`, as the sync gateway would. */
function relay(from: Awareness, to: Awareness) {
  applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [from.clientID]), 'remote');
}

describe('drawingForPresence', () => {
  it('copies the drawing, so later pen moves do not change what was published', () => {
    const live: Drawing = { ...drawing, points: [...drawing.points], pressure: [0.1, 0.2] };
    const published = drawingForPresence(live);
    live.points.push(20, 20);
    live.pressure?.push(0.3);
    expect(published).toEqual({ ...drawing, pressure: [0.1, 0.2] });
  });

  it('rounds points and pressure to hundredths', () => {
    const raw: Drawing = {
      ...drawing,
      points: [10.123456, -20.987654, 0.004, -0.004],
      pressure: [Math.fround(0.123456), Math.fround(0.98765)],
    };
    expect(drawingForPresence(raw)).toEqual({
      ...drawing,
      points: [10.12, -20.99, 0, 0],
      pressure: [0.12, 0.99],
    });
  });

  it('keeps a full stroke of raw pointer floats well under the presence byte cap', () => {
    // Every tick resends the whole stroke, so its size times 15 Hz is the bandwidth.
    const full: Drawing = {
      ...drawing,
      points: Array.from(
        { length: MAX_STROKE_POINTS * 2 },
        (_, i) => -12345.678901234567 - i * 0.1234567891,
      ),
      pressure: Array.from({ length: MAX_STROKE_POINTS }, (_, i) =>
        Math.fround(0.123456789 + (i % 7) * 0.1),
      ),
    };
    const state = {
      name: 'Ada Lovelace',
      participantId: 'V1StGXR8_Z5jdHi6B-myT',
      color: participantColors[1],
      cursor: { x: -12345.678901234567, y: 9876.54321 },
      drawing: drawingForPresence(full),
    };
    const bytes = new TextEncoder().encode(JSON.stringify(state)).byteLength;
    expect(bytes).toBeLessThan(MAX_PRESENCE_STATE_BYTES / 2);
  });

  it(`keeps a long stroke within ${MAX_STROKE_POINTS} points, pressure in step`, () => {
    const count = MAX_STROKE_POINTS + 500;
    const long: Drawing = {
      ...drawing,
      points: Array.from({ length: count }, (_, i) => [i, Math.sin(i / 8) * 40]).flat(),
      pressure: Array.from({ length: count }, () => 0.5),
    };
    const published = drawingForPresence(long);
    expect(published.points.length / 2).toBeLessThanOrEqual(MAX_STROKE_POINTS);
    expect(published.pressure).toHaveLength(published.points.length / 2);
  });
});

describe('remoteDrawings', () => {
  it('lists others’ strokes in progress, never this participant’s own', () => {
    const me = participant();
    const them = participant();
    me.setLocalStateField('drawing', drawing);
    them.setLocalStateField('drawing', { ...drawing, color: 'blue' });
    relay(them, me);
    expect(remoteDrawings(me)).toEqual([
      { clientId: them.clientID, drawing: { ...drawing, color: 'blue' }, color: null },
    ]);
  });

  it('carries the drawer’s participant color, when it is a palette color', () => {
    const me = participant();
    const plum = participant();
    const forged = participant();
    plum.setLocalState({ color: participantColors[3], drawing });
    forged.setLocalState({ color: 'url(https://example.com/x)', drawing });
    relay(plum, me);
    relay(forged, me);
    expect(remoteDrawings(me)).toEqual([
      { clientId: plum.clientID, drawing, color: participantColors[3] },
      { clientId: forged.clientID, drawing, color: null },
    ]);
  });

  it('skips participants not drawing, and drawings that fail validation', () => {
    const me = participant();
    const idle = participant();
    const bad = participant();
    idle.setLocalState({ name: 'Ada', drawing: null });
    bad.setLocalState({ drawing: { points: [0, 0, 1], color: 'ink', width: 3 } });
    relay(idle, me);
    relay(bad, me);
    expect(remoteDrawings(me)).toEqual([]);
  });
});

describe('createRemoteDrawingStore', () => {
  it('updates when another participant starts, continues and finishes a stroke', () => {
    const me = participant();
    const them = participant();
    const store = createRemoteDrawingStore(me);
    const onChange = vi.fn();
    const unsubscribe = store.subscribe(onChange);

    them.setLocalStateField('drawing', drawing);
    relay(them, me);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toEqual([{ clientId: them.clientID, drawing, color: null }]);

    const longer = { ...drawing, points: [...drawing.points, 20, 20] };
    them.setLocalStateField('drawing', longer);
    relay(them, me);
    expect(store.getSnapshot()[0]?.drawing).toEqual(longer);

    them.setLocalStateField('drawing', null);
    relay(them, me);
    expect(store.getSnapshot()).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it('drops the stroke of a participant who leaves mid-stroke', () => {
    const me = participant();
    const them = participant();
    them.setLocalStateField('drawing', drawing);
    relay(them, me);
    const store = createRemoteDrawingStore(me);
    const unsubscribe = store.subscribe(() => undefined);
    expect(store.getSnapshot()).toHaveLength(1);
    removeAwarenessStates(me, [them.clientID], 'remote');
    expect(store.getSnapshot()).toEqual([]);
    unsubscribe();
  });

  it('ignores this participant’s own updates and others’ while nobody draws', () => {
    const me = participant();
    const them = participant();
    const store = createRemoteDrawingStore(me);
    const onChange = vi.fn();
    const unsubscribe = store.subscribe(onChange);
    const before = store.getSnapshot();
    me.setLocalStateField('drawing', drawing);
    them.setLocalStateField('cursor', { x: 1, y: 2 });
    relay(them, me);
    expect(onChange).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(before);
    unsubscribe();
  });

  it('stops listening once unsubscribed', () => {
    const me = participant();
    const them = participant();
    const store = createRemoteDrawingStore(me);
    const onChange = vi.fn();
    store.subscribe(onChange)();
    them.setLocalStateField('drawing', drawing);
    relay(them, me);
    expect(onChange).not.toHaveBeenCalled();
  });
});
