import { describe, expect, it } from 'vitest';
import { MAX_BATCH_BYTES, MAX_BATCH_UPDATES, UpdateInbox } from './inbox';

const item = (id: number, bytes = 1) => ({ id, update: new Uint8Array(bytes) });

describe('UpdateInbox (#141)', () => {
  it('asks for a take only when an update lands in an empty inbox', () => {
    const inbox = new UpdateInbox<ReturnType<typeof item>>();
    expect([inbox.push(item(1)), inbox.push(item(2)), inbox.push(item(3))]).toEqual([
      true,
      false,
      false,
    ]);
    expect(inbox.take()).toEqual({ batch: [item(1), item(2), item(3)], more: false });
    expect(inbox.push(item(4))).toBe(true);
  });

  /** Sizes of the queued updates, and the batches successive takes return. */
  const cases: { name: string; sizes: number[]; batches: number[] }[] = [
    { name: 'one update', sizes: [10], batches: [1] },
    { name: 'empty updates', sizes: [0, 0, 0], batches: [3] },
    {
      name: 'exactly the count limit',
      sizes: Array(MAX_BATCH_UPDATES).fill(1),
      batches: [MAX_BATCH_UPDATES],
    },
    {
      name: 'one past the count limit',
      sizes: Array(MAX_BATCH_UPDATES + 1).fill(1),
      batches: [MAX_BATCH_UPDATES, 1],
    },
    {
      name: 'three times the count limit',
      sizes: Array(MAX_BATCH_UPDATES * 3).fill(1),
      batches: [MAX_BATCH_UPDATES, MAX_BATCH_UPDATES, MAX_BATCH_UPDATES],
    },
    { name: 'exactly the byte limit', sizes: [MAX_BATCH_BYTES - 1, 1], batches: [2] },
    { name: 'one byte past the byte limit', sizes: [MAX_BATCH_BYTES, 1], batches: [1, 1] },
    { name: 'an update over the byte limit alone', sizes: [MAX_BATCH_BYTES + 5], batches: [1] },
    {
      name: 'an oversized update between small ones',
      sizes: [5, MAX_BATCH_BYTES + 5, 5],
      batches: [1, 1, 1],
    },
    {
      name: 'halves of the byte limit',
      sizes: Array(5).fill(MAX_BATCH_BYTES / 2),
      batches: [2, 2, 1],
    },
  ];

  it.each(cases)('takes $name in batches $batches, oldest first', ({ sizes, batches }) => {
    const inbox = new UpdateInbox<ReturnType<typeof item>>();
    sizes.forEach((bytes, id) => inbox.push(item(id, bytes)));
    const taken: number[][] = [];
    for (let more = true; more;) {
      const next = inbox.take();
      taken.push(next.batch.map(({ id }) => id));
      more = next.more;
    }
    expect(taken.map((batch) => batch.length)).toEqual(batches);
    expect(taken.flat()).toEqual(sizes.map((_, id) => id));
  });
});
