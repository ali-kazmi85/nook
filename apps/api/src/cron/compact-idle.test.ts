import { describe, expect, it } from 'vitest';
import type { CompactResult } from '../db/repository';
import { CorruptSnapshotError } from '../db/merge';
import { compactIdleBoards, type IdleCompactor } from './compact-idle';

function fakeCompactor(ids: string[], results: Record<string, CompactResult | Error> = {}) {
  const compacted: string[] = [];
  const asked: { idleForMs: number; limit: number }[] = [];
  const compactor: IdleCompactor = {
    async idleBoards(idleForMs, limit) {
      asked.push({ idleForMs, limit });
      return ids.slice(0, limit);
    },
    async compact(id) {
      compacted.push(id);
      const result = results[id] ?? { rows: 1, corrupt: [], corruptSnapshot: null };
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { compactor, compacted, asked };
}

describe('compactIdleBoards', () => {
  it('compacts every idle board and logs a summary', async () => {
    const { compactor, compacted, asked } = fakeCompactor(['a', 'b'], {
      b: { rows: 4, corrupt: [], corruptSnapshot: null },
    });
    const events: Record<string, unknown>[] = [];

    const result = await compactIdleBoards(compactor, (e) => events.push(e), {
      idleForMs: 1_000,
      maxBoards: 10,
    });

    expect(asked).toEqual([{ idleForMs: 1_000, limit: 10 }]);
    expect(compacted).toEqual(['a', 'b']);
    expect(result).toEqual({ boards: 2, rows: 5, failed: 0, more: false });
    expect(events.at(-1)).toMatchObject({ event: 'cron_compact', boards: 2, rows: 5 });
  });

  it('logs a failed board and carries on with the rest', async () => {
    const { compactor, compacted } = fakeCompactor(['a', 'b', 'c'], { b: new Error('boom') });
    const events: Record<string, unknown>[] = [];

    const result = await compactIdleBoards(compactor, (e) => events.push(e));

    expect(compacted).toEqual(['a', 'b', 'c']);
    expect(result).toMatchObject({ boards: 2, failed: 1 });
    expect(events).toContainEqual({
      event: 'compact_fail',
      board: 'b',
      error_code: 'Error',
      error: 'boom',
    });
  });

  it('logs persist_corrupt for each corrupt row a compaction skipped', async () => {
    const { compactor } = fakeCompactor(['a'], {
      a: { rows: 3, corrupt: [7, 9], corruptSnapshot: null },
    });
    const events: Record<string, unknown>[] = [];

    await compactIdleBoards(compactor, (e) => events.push(e));

    expect(events.filter((e) => e.event === 'persist_corrupt')).toEqual([
      { event: 'persist_corrupt', board: 'a', seq: 7 },
      { event: 'persist_corrupt', board: 'a', seq: 9 },
    ]);
  });

  it('logs snapshot_corrupt for a rebuilt snapshot, and for one it could not rebuild (#143)', async () => {
    const { compactor, compacted } = fakeCompactor(['a', 'b', 'c'], {
      a: { rows: 2, corrupt: [], corruptSnapshot: 40 },
      b: new CorruptSnapshotError(55),
    });
    const events: Record<string, unknown>[] = [];

    const result = await compactIdleBoards(compactor, (e) => events.push(e));

    expect(compacted).toEqual(['a', 'b', 'c']);
    expect(result).toMatchObject({ boards: 2, failed: 1 });
    expect(events.filter((e) => e.event === 'snapshot_corrupt')).toEqual([
      { event: 'snapshot_corrupt', board: 'a', upto_seq: 40, recovered: true },
      { event: 'snapshot_corrupt', board: 'b', upto_seq: 55, recovered: false },
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'compact_fail',
        board: 'b',
        error_code: 'CorruptSnapshotError',
      }),
    );
  });

  it('stops starting compactions once the time budget is spent', async () => {
    const { compactor, compacted } = fakeCompactor(['a', 'b', 'c']);
    let clock = 0;
    const slow: IdleCompactor = {
      idleBoards: compactor.idleBoards,
      async compact(id) {
        clock += 40;
        return compactor.compact(id);
      },
    };

    const result = await compactIdleBoards(slow, () => undefined, {
      budgetMs: 70,
      now: () => clock,
    });

    expect(compacted).toEqual(['a', 'b']);
    expect(result).toMatchObject({ boards: 2, more: true });
  });

  it('reports more when a full batch may have left boards behind', async () => {
    const { compactor } = fakeCompactor(['a', 'b', 'c']);

    expect(await compactIdleBoards(compactor, () => undefined, { maxBoards: 2 })).toMatchObject({
      boards: 2,
      more: true,
    });
  });
});
