import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness, removeAwarenessStates } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { AwarenessCoalescer, encodeAwarenessChunks } from './awareness-coalescer';
import { decodeAwarenessUpdate } from './protocol';

describe('AwarenessCoalescer (#52)', () => {
  let sent: number[][];
  let coalescer: AwarenessCoalescer;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    coalescer = new AwarenessCoalescer(100, (clients) => sent.push(clients));
  });

  afterEach(() => {
    coalescer.close();
    vi.useRealTimers();
  });

  it('sends the first change after a quiet interval at once', () => {
    coalescer.add([1]);

    expect(sent).toEqual([[1]]);
  });

  it('gathers changes within an interval into one send at its end', () => {
    coalescer.add([1]);
    vi.advanceTimersByTime(10);
    coalescer.add([2]);
    coalescer.add([1, 3]);
    vi.advanceTimersByTime(30);
    coalescer.add([2]);
    expect(sent).toEqual([[1]]);

    vi.advanceTimersByTime(60);

    expect(sent).toEqual([[1], [2, 1, 3]]);
  });

  it('sends at most once per interval under constant changes', () => {
    for (let ms = 0; ms < 1_000; ms += 10) {
      coalescer.add([ms % 7]);
      vi.advanceTimersByTime(10);
    }

    expect(sent.length).toBeLessThanOrEqual(11);
    expect(sent.length).toBeGreaterThanOrEqual(10);
  });

  it('sends nothing when nothing changed', () => {
    coalescer.add([]);
    coalescer.flush();
    vi.advanceTimersByTime(1_000);

    expect(sent).toEqual([]);
  });

  it('flushes pending changes on demand, and the timer then sends nothing more', () => {
    coalescer.add([1]);
    coalescer.add([2]);

    coalescer.flush();
    vi.advanceTimersByTime(1_000);

    expect(sent).toEqual([[1], [2]]);
  });

  it('drops pending changes and its timer on close', () => {
    coalescer.add([1]);
    coalescer.add([2]);

    coalescer.close();
    vi.advanceTimersByTime(1_000);

    expect(sent).toEqual([[1]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores changes after close, starting no timer', () => {
    coalescer.close();

    coalescer.add([1]);
    vi.advanceTimersByTime(1_000);

    expect(sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('encodeAwarenessChunks (#52)', () => {
  function awarenessOf(states: Record<number, unknown>) {
    const awareness = new Awareness(new Y.Doc());
    awareness.setLocalState(null);
    for (const [id, state] of Object.entries(states)) {
      awareness.states.set(Number(id), state as Record<string, unknown>);
      awareness.meta.set(Number(id), { clock: 3, lastUpdated: 0 });
    }
    return awareness;
  }

  it('encodes the current state and clock of each client, null for one that left', () => {
    const awareness = awarenessOf({ 1: { name: 'Ada' }, 2: { name: 'Bo' } });
    removeAwarenessStates(awareness, [2], 'test');

    const chunks = encodeAwarenessChunks(awareness, [1, 2]);

    expect(chunks.map(decodeAwarenessUpdate)).toEqual([
      [
        { clientId: 1, clock: 3, json: '{"name":"Ada"}' },
        { clientId: 2, clock: 3, json: 'null' },
      ],
    ]);
  });

  it('skips clients it has never heard of', () => {
    const awareness = awarenessOf({ 1: { name: 'Ada' } });

    expect(encodeAwarenessChunks(awareness, [9]).map(decodeAwarenessUpdate)).toEqual([]);
  });

  it('splits into updates of at most the byte cap, never splitting an entry', () => {
    const big = 'x'.repeat(400);
    const awareness = awarenessOf({ 1: { big }, 2: { big }, 3: { big } });

    const chunks = encodeAwarenessChunks(awareness, [1, 2, 3], 900);

    expect(chunks.map((chunk) => decodeAwarenessUpdate(chunk)?.map((e) => e.clientId))).toEqual([
      [1, 2],
      [3],
    ]);
    for (const chunk of chunks) expect(chunk.byteLength).toBeLessThanOrEqual(900);
  });
});
