import { MESSAGE_BYTE_BUDGET } from './doc/limits';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  UPLOAD_BURST_BYTES,
  UPLOAD_BYTES_PER_SECOND,
  UploadQueue,
  type Upload,
} from './uploadQueue';

const MB = 1_048_576;

/** Bytes that never merge with a neighbour: together they pass one piece. */
const big = (bytes = 0.6 * MB) => new Uint8Array(Math.round(bytes));

describe('UploadQueue', () => {
  let sent: Upload[];
  let queue: UploadQueue;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    queue = new UploadQueue((upload) => sent.push(upload), Date.now);
  });

  afterEach(() => {
    queue.clear();
    vi.useRealTimers();
  });

  it('paces at half the gateway’s byte budget', () => {
    expect(UPLOAD_BURST_BYTES).toBe(MESSAGE_BYTE_BUDGET.burst / 2);
    expect(UPLOAD_BYTES_PER_SECOND).toBe(MESSAGE_BYTE_BUDGET.perSecond / 2);
  });

  it('sends at once while within the burst', () => {
    queue.push(big(), true);
    queue.push(big());
    expect(sent.map((u) => [u.update.byteLength, u.step2])).toEqual([
      [big().byteLength, true],
      [big().byteLength, false],
    ]);
  });

  it('sends a backlog past the burst over time, in order, never ahead of the budget', () => {
    const backlog = Array.from({ length: 20 }, (_, i) => {
      const update = big();
      update[0] = i;
      return update;
    });
    for (const update of backlog) queue.push(update);
    const firstBurst = sent.length;
    expect(firstBurst).toBe(Math.floor(UPLOAD_BURST_BYTES / big().byteLength));

    for (let second = 1; sent.length < backlog.length; second++) {
      vi.advanceTimersByTime(1_000);
      const bytes = sent.reduce((sum, u) => sum + u.update.byteLength, 0);
      expect(bytes).toBeLessThanOrEqual(UPLOAD_BURST_BYTES + second * UPLOAD_BYTES_PER_SECOND);
      expect(second).toBeLessThan(30);
    }
    expect(sent.map((u) => u.update[0])).toEqual(backlog.map((_, i) => i));
  });

  it('merges updates that wait while they fit in one piece, so frames stay few', () => {
    for (let i = 0; i < 8; i++) queue.push(big());
    expect(sent.length).toBeLessThan(8);
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => updates.push(u));
    for (let i = 0; i < 500; i++) doc.getMap('meta').set(`k${i % 10}`, i);
    for (const update of updates) queue.push(update);

    vi.advanceTimersByTime(10_000);

    // The 500 small updates went out as one frame, after the large ones.
    expect(sent).toHaveLength(9);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, sent[8]?.update ?? new Uint8Array());
    expect(replica.getMap('meta').toJSON()).toEqual(doc.getMap('meta').toJSON());
  });

  it('sends an update larger than the whole burst once the bucket is full', () => {
    queue.push(big(UPLOAD_BURST_BYTES + 1));
    expect(sent).toHaveLength(1);
    queue.push(big());
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(4_000);
    expect(sent).toHaveLength(2);
  });

  it('drops what waits, and its timer, when cleared', () => {
    for (let i = 0; i < 10; i++) queue.push(big());
    const before = sent.length;
    expect(vi.getTimerCount()).toBe(1);

    queue.clear();

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(sent).toHaveLength(before);
  });
});
