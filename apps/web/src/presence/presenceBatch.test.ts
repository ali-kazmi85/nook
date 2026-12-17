import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { PRESENCE_BROADCAST_INTERVAL, presenceBatchFor } from './presenceBatch';

let awareness: Awareness;
let frames: Record<string, unknown>[];

beforeEach(() => {
  vi.useFakeTimers();
  awareness = new Awareness(new Y.Doc());
  frames = [];
  // Every 'update' is a frame the sync provider sends.
  awareness.on('update', () => frames.push({ ...awareness.getLocalState() }));
});

afterEach(() => {
  awareness.destroy();
  vi.useRealTimers();
});

describe('presenceBatchFor', () => {
  it('is one batch per awareness', () => {
    expect(presenceBatchFor(awareness)).toBe(presenceBatchFor(awareness));
  });

  it('sends a cursor and a stroke scheduled together in one frame, at most 15 Hz', () => {
    const batch = presenceBatchFor(awareness);
    batch.schedule({ cursor: { x: 1, y: 1 } });
    expect(frames).toEqual([{ cursor: { x: 1, y: 1 } }]);

    batch.schedule({ cursor: { x: 2, y: 2 } });
    batch.schedule({ drawing: 'stroke' });
    batch.schedule({ cursor: { x: 3, y: 3 } });
    expect(frames).toHaveLength(1);

    vi.advanceTimersByTime(PRESENCE_BROADCAST_INTERVAL);
    expect(frames).toEqual([
      { cursor: { x: 1, y: 1 } },
      { cursor: { x: 3, y: 3 }, drawing: 'stroke' },
    ]);
  });

  it('publishes at once, taking along whatever was waiting', () => {
    const batch = presenceBatchFor(awareness);
    batch.schedule({ cursor: { x: 1, y: 1 } });
    batch.schedule({ cursor: { x: 2, y: 2 }, drawing: 'stroke' });
    batch.publish({ drawing: null });
    expect(frames.at(-1)).toEqual({ cursor: { x: 2, y: 2 }, drawing: null });
    vi.advanceTimersByTime(PRESENCE_BROADCAST_INTERVAL * 2);
    expect(frames).toHaveLength(2);
  });

  it('sends nothing for a change that changes nothing', () => {
    const batch = presenceBatchFor(awareness);
    batch.publish({ cursor: null, drawing: null });
    batch.publish({ selection: [] });
    expect(frames).toEqual([{ selection: [] }]);
    batch.publish({ selection: [] });
    expect(frames).toHaveLength(1);
    batch.publish({ selection: ['a'] });
    batch.publish({ selection: ['a'] });
    expect(frames).toEqual([{ selection: [] }, { selection: ['a'] }]);
  });

  it('never brings a closed board’s presence back', () => {
    const batch = presenceBatchFor(awareness);
    batch.schedule({ cursor: { x: 1, y: 1 } });
    batch.schedule({ cursor: { x: 2, y: 2 } });
    awareness.destroy();
    vi.advanceTimersByTime(PRESENCE_BROADCAST_INTERVAL);
    batch.publish({ cursor: null });
    expect(awareness.getLocalState()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
