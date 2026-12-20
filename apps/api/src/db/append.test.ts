import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MAX_MESSAGE_BYTES } from '@nook/shared';
import { createDb, type DbHandle } from './client';
import { migrateDb } from './migrate';
import {
  appendUpdate,
  appendUpdates,
  compact,
  createBoardIfAbsent,
  getBoardBySlug,
  loadBoardState,
} from './repository';
import { boardUpdates, boards } from './schema';
import {
  FRESH_DATABASE_TEST_TIMEOUT_MS,
  testDatabaseUrl,
  withFreshDatabase,
} from './test-database';
import { MAX_BATCH_UPDATES } from '../sync/inbox';
import { countingPgProxy, type CountingPgProxy } from '../test/pg-wire';
import { generator, session } from '../test/sessions';

const databaseUrl = testDatabaseUrl();

const uniqueSlug = (prefix: string) => `${prefix}-${randomUUID()}`;

/** A board's rows as stored, by seq. */
async function storedRows(db: DbHandle['db'], boardId: string) {
  return db
    .select({ seq: boardUpdates.seq, update: boardUpdates.update, origin: boardUpdates.origin })
    .from(boardUpdates)
    .where(eq(boardUpdates.boardId, boardId))
    .orderBy(asc(boardUpdates.seq));
}

/** An update whose bytes no other in the test share: `tag` first, then `filler` bytes. */
function tagged(tag: string, filler = 0): Uint8Array {
  return new Uint8Array([
    ...Buffer.from(tag),
    ...Array.from({ length: filler }, (_, i) => i % 256),
  ]);
}

/**
 * Runs `run` while another session holds the board row lock, until `run`'s statement is
 * waiting on it; then `whileWaiting` runs in the holder's transaction, and the holder
 * commits. Returns what `run` settled with (a rejection as `{ error }`), and the waiter's pid.
 */
async function whileLocked<T>(
  boardId: string,
  run: () => Promise<T>,
  whileWaiting: (holder: pg.Client, waiterPid: number) => Promise<void>,
): Promise<{ settled: { value: T } | { error: unknown } }> {
  const holder = new pg.Client({ connectionString: databaseUrl });
  const observer = new pg.Client({ connectionString: databaseUrl });
  await Promise.all([holder.connect(), observer.connect()]);
  try {
    await holder.query('BEGIN');
    const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await holder.query('SELECT id FROM boards WHERE id = $1 FOR UPDATE', [boardId]);
    const pending = run().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    let waiterPid = 0;
    for (let i = 0; i < 500 && !waiterPid; i++) {
      const blocked = await observer.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
         WHERE $1 = ANY(pg_blocking_pids(pid)) AND state = 'active'`,
        [rows[0]?.pid],
      );
      waiterPid = blocked.rows[0]?.pid ?? 0;
      if (!waiterPid) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!waiterPid) throw new Error('the append never waited on the board row lock');
    await whileWaiting(holder, waiterPid);
    await holder.query('COMMIT');
    return { settled: await pending };
  } finally {
    await Promise.all([holder.end(), observer.end()]);
  }
}

describe.skipIf(!databaseUrl)('appendUpdates in one statement (#218)', () => {
  let handle: DbHandle;
  let other: DbHandle;

  beforeAll(() => {
    handle = createDb(databaseUrl as string);
    // A second pool: its connections are other sessions, as another instance's would be.
    other = createDb(databaseUrl as string);
  });

  afterAll(async () => {
    await Promise.all([handle.close(), other.close()]);
  });

  describe('round trips, counted on the wire (node-postgres)', () => {
    let proxy: CountingPgProxy;
    let counted: DbHandle;

    beforeAll(async () => {
      proxy = await countingPgProxy(databaseUrl as string);
      counted = createDb(proxy.url);
    });

    afterAll(async () => {
      await counted.close();
      await proxy.close();
    });

    /**
     * Round trips (`Z`), statements (`C`) and new connections while `run` runs, and whether
     * the proxy read every stream in step (otherwise the counts mean nothing).
     */
    async function measure(run: () => Promise<unknown>) {
      const before = { z: proxy.count('Z'), c: proxy.count('C'), n: proxy.connections() };
      await run();
      return {
        roundTrips: proxy.count('Z') - before.z,
        statements: proxy.count('C') - before.c,
        connections: proxy.connections() - before.n,
        inStep: proxy.inStep(),
      };
    }

    it('counts each statement of a transaction as a round trip', async () => {
      expect(counted.driver).toBe('node-postgres');
      await counted.db.execute(sql`SELECT 1`);
      const transaction = await measure(() =>
        counted.db.transaction(async (tx) => {
          await tx.execute(sql`SELECT 1`);
          await tx.execute(sql`SELECT 2`);
          await tx.execute(sql`SELECT 3`);
        }),
      );
      expect(transaction).toEqual({ roundTrips: 5, statements: 5, connections: 0, inStep: true });
    });

    it('stores a batch in one round trip and one statement, and a single update too', async () => {
      const { board } = await createBoardIfAbsent(counted.db, uniqueSlug('trips'), 'Trips');
      const batch = [tagged('a'), tagged('b'), tagged('c')];

      expect(await measure(() => appendUpdates(counted.db, board.id, batch, 'i'))).toEqual({
        roundTrips: 1,
        statements: 1,
        connections: 0,
        inStep: true,
      });
      expect(await measure(() => appendUpdate(counted.db, board.id, tagged('d')))).toEqual({
        roundTrips: 1,
        statements: 1,
        connections: 0,
        inStep: true,
      });
      expect((await storedRows(handle.db, board.id)).map((r) => r.update)).toEqual([
        ...batch,
        tagged('d'),
      ]);
    });

    it('refuses an empty batch without a round trip', async () => {
      const { board } = await createBoardIfAbsent(counted.db, uniqueSlug('empty'), 'Empty');
      let error: unknown;
      const trips = await measure(() =>
        appendUpdates(counted.db, board.id, []).catch((e: unknown) => {
          error = e;
        }),
      );
      expect(String(error)).toContain('appendUpdates needs at least one update');
      expect(trips).toEqual({ roundTrips: 0, statements: 0, connections: 0, inStep: true });
      expect((await getBoardBySlug(handle.db, board.slug))?.lastSeq).toBe(0);
    });
  });

  it('takes no seq before it holds the board row lock (ADR-004)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('order'), 'Order');
    let heldSeq = 0;
    const { settled } = await whileLocked(
      board.id,
      () => appendUpdates(handle.db, board.id, [tagged('x'), tagged('y')]),
      async (holder) => {
        const { rows } = await holder.query<{ seq: string }>(
          `SELECT nextval(pg_get_serial_sequence('board_updates', 'seq')) AS seq`,
        );
        heldSeq = Number(rows[0]?.seq);
      },
    );
    expect(settled).toHaveProperty('value');
    const seqs = (settled as { value: number[] }).value;
    expect(Math.min(...seqs)).toBeGreaterThan(heldSeq);
  });

  it('moves last_seq past the seq an appender before it stored, under the same lock', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('epq'), 'EPQ');
    let heldSeq = 0;
    const { settled } = await whileLocked(
      board.id,
      () => appendUpdates(handle.db, board.id, [tagged('after-1'), tagged('after-2')], 'second'),
      // What an append that held the lock first does: a row, then last_seq, in its transaction.
      async (holder) => {
        const { rows } = await holder.query<{ seq: string }>(
          `INSERT INTO board_updates (board_id, update, origin) VALUES ($1, $2, 'first')
           RETURNING seq`,
          [board.id, Buffer.from(tagged('before'))],
        );
        heldSeq = Number(rows[0]?.seq);
        await holder.query('UPDATE boards SET last_seq = $2 WHERE id = $1', [board.id, heldSeq]);
      },
    );
    const seqs = (settled as { value: number[] }).value;

    expect(Math.min(...seqs)).toBeGreaterThan(heldSeq);
    expect((await getBoardBySlug(handle.db, board.slug))?.lastSeq).toBe(Math.max(...seqs));
    const rows = await storedRows(handle.db, board.id);
    expect(rows.map((r) => [r.seq, Buffer.from(r.update).toString(), r.origin])).toEqual([
      [heldSeq, 'before', 'first'],
      [seqs[0], 'after-1', 'second'],
      [seqs[1], 'after-2', 'second'],
    ]);
  });

  it('writes nothing when the statement is cancelled while it waits for the lock', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('cancel'), 'Cancel');
    const before = (await getBoardBySlug(handle.db, board.slug)) as typeof board;
    const { settled } = await whileLocked(
      board.id,
      () => appendUpdates(other.db, board.id, [tagged('never-1'), tagged('never-2')]),
      async (holder, waiterPid) => {
        await holder.query('SELECT pg_cancel_backend($1)', [waiterPid]);
        // The cancel lands before the holder lets go of the lock.
        for (let i = 0; i < 500; i++) {
          const { rows } = await holder.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND state = 'active'`,
            [waiterPid],
          );
          if (rows[0]?.n === 0) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error('the cancelled append kept running');
      },
    );

    expect(settled).toMatchObject({ error: { cause: { code: '57014' } } });
    expect(await storedRows(handle.db, board.id)).toEqual([]);
    const after = (await getBoardBySlug(handle.db, board.slug)) as typeof board;
    expect([after.lastSeq, after.updatedAt]).toEqual([before.lastSeq, before.updatedAt]);
  });

  it('refuses a board that does not exist, or an id that is not one, and stores nothing', async () => {
    const missing = randomUUID();
    await expect(appendUpdates(handle.db, missing, [tagged('m1'), tagged('m2')])).rejects.toThrow(
      `board ${missing} not found`,
    );
    expect(await storedRows(handle.db, missing)).toEqual([]);
    await expect(appendUpdates(handle.db, 'not-a-uuid', [tagged('m3')])).rejects.toMatchObject({
      cause: { code: '22P02' },
    });
  });

  /**
   * Two pools (two instances) append batches to one board at once. Exact oracle: every
   * update is stored once, at the seq its call returned, with its origin; each batch's seqs
   * follow its order and no other batch's seq falls between them (appends to a board are
   * serialized, ADR-004); `last_seq` is the highest seq.
   */
  it('stores interleaved batches from two connections whole, in order, each exactly once', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('two'), 'Two');
    const { pick } = generator(218);
    const calls = Array.from({ length: 40 }, (_, b) => ({
      db: b % 2 === 0 ? handle.db : other.db,
      origin: `pool-${b % 2}`,
      updates: Array.from({ length: 1 + pick(6) }, (_, i) => tagged(`${b}:${i}`, pick(300))),
    }));

    const results = await Promise.all(
      calls.map((c) => appendUpdates(c.db, board.id, c.updates, c.origin)),
    );

    const expected = calls
      .flatMap((c, b) =>
        c.updates.map((u, i) => ({ seq: results[b]?.[i] as number, update: u, origin: c.origin })),
      )
      .sort((x, y) => x.seq - y.seq);
    const rows = await storedRows(handle.db, board.id);
    expect(rows).toEqual(expected);
    const ranges = results
      .map((seqs) => [seqs[0] as number, seqs.at(-1) as number])
      .sort((x, y) => (x[0] as number) - (y[0] as number));
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i]?.[0]).toBeGreaterThan(ranges[i - 1]?.[1] as number);
    }
    expect((await getBoardBySlug(handle.db, board.slug))?.lastSeq).toBe(rows.at(-1)?.seq);
  });

  /**
   * Batches from two pools race two compaction loops. Every update is its own client's
   * (no update builds on another), so whatever order they're stored in, a load must hold
   * each of them: exact oracle, the key every update set.
   */
  it('loses no update when batches from two connections race compactions', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('race'), 'Race');
    const { pick } = generator(4_218);
    const keys: string[] = [];
    const batches = Array.from({ length: 30 }, (_, b) =>
      Array.from({ length: 1 + pick(5) }, (_, i) => {
        const doc = new Y.Doc();
        keys.push(`${b}.${i}`);
        doc.getMap('keys').set(`${b}.${i}`, b);
        return Y.encodeStateAsUpdate(doc);
      }),
    );
    let appending = true;
    // Compactions that folded rows and finished while appends were still going: the race.
    let foldedDuringAppends = 0;
    const compacting = Promise.all(
      [handle, other].map(async ({ db }) => {
        while (appending) {
          const { rows } = await compact(db, board.id);
          if (rows > 0 && appending) foldedDuringAppends += 1;
        }
      }),
    );
    try {
      await Promise.all(
        [handle, other].map(async ({ db }, p) => {
          for (let b = p; b < batches.length; b += 2) {
            await appendUpdates(db, board.id, batches[b] as Uint8Array[]);
          }
        }),
      );
    } finally {
      appending = false;
      await compacting;
    }
    await compact(handle.db, board.id);

    expect(foldedDuringAppends).toBeGreaterThan(0);
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, (await loadBoardState(handle.db, board.id)).update);
    expect(Object.keys(loaded.getMap('keys').toJSON()).sort()).toEqual([...keys].sort());
  });

  /**
   * Input space of what an append stores. 60 seeds, each a batch of 1–256 updates (the
   * gateway's cap) of 0–2048 bytes, with bytes that need escaping in text (0x00, `\`, `'`)
   * forced in, and an origin from a table of awkward strings: stored bytes, origin and order
   * must match exactly, and `last_seq` the last seq.
   */
  it('stores any batch byte for byte, in order, with its origin (60 seeds)', async () => {
    const origins = [
      null,
      '',
      ' ',
      '\t\n',
      'instance-a',
      'ünïcødé ✏️',
      "'; DROP TABLE boards; --",
      '$1',
      '\\x00',
      'x'.repeat(64),
    ];
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('space'), 'Space');
    let stored = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const { pick } = generator(seed);
      const size = seed === 1 ? MAX_BATCH_UPDATES : 1 + pick(MAX_BATCH_UPDATES);
      const updates = Array.from({ length: size }, () => {
        const bytes = new Uint8Array(pick(2049));
        for (let i = 0; i < bytes.length; i++) bytes[i] = pick(256);
        if (bytes.length >= 3) bytes.set([0x00, 0x5c, 0x27], pick(bytes.length - 2));
        return bytes;
      });
      const origin = origins[seed % origins.length] as string | null;

      const seqs = await appendUpdates(handle.db, board.id, updates, origin);

      const rows = (await storedRows(handle.db, board.id)).slice(stored);
      expect(rows, `seed ${seed}`).toEqual(
        updates.map((update, i) => ({ seq: seqs[i], update, origin })),
      );
      stored += size;
      expect((await getBoardBySlug(handle.db, board.slug))?.lastSeq).toBe(seqs.at(-1));
    }
  }, 60_000);

  it('stores a batch at the gateway caps: 256 updates, and one update of a whole message', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('caps'), 'Caps');
    const each = Math.floor(MAX_MESSAGE_BYTES / MAX_BATCH_UPDATES);
    const full = Array.from({ length: MAX_BATCH_UPDATES }, (_, i) => tagged(`${i}:`, each - 6));
    const whole = tagged('whole:', MAX_MESSAGE_BYTES - 6);

    const seqs = [
      ...(await appendUpdates(handle.db, board.id, full)),
      ...(await appendUpdates(handle.db, board.id, [whole])),
    ];

    const rows = await storedRows(handle.db, board.id);
    expect(rows.map((r) => r.seq)).toEqual(seqs);
    expect(rows.map((r) => Buffer.from(r.update))).toEqual(
      [...full, whole].map((u) => Buffer.from(u)),
    );
  });

  /**
   * Yjs input space: 40 recorded sessions (1–3 clients, every op type, offline clients
   * reconnecting with batched rows), stored in batches of random size, load back as the
   * session's server state, before and after a compaction.
   */
  it('loads back every recorded session stored in random batches (40 seeds)', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const { log, pick } = session(seed);
      const { board } = await createBoardIfAbsent(handle.db, uniqueSlug(`yjs-${seed}`), 'Yjs');
      for (let at = 0; at < log.length;) {
        const size = 1 + pick(8);
        await appendUpdates(handle.db, board.id, log.slice(at, at + size), `seed-${seed}`);
        at += size;
      }
      const expected = Y.encodeStateVectorFromUpdate(Y.mergeUpdates(log));
      const loads = async () =>
        Y.encodeStateVectorFromUpdate((await loadBoardState(handle.db, board.id)).update);
      expect(await loads(), `seed ${seed}`).toEqual(expected);
      await compact(handle.db, board.id);
      expect(await loads(), `seed ${seed} compacted`).toEqual(expected);
      expect((await storedRows(handle.db, board.id)).map((r) => r.update)).toEqual(log);
    }
  }, 60_000);
});

/**
 * A failure inside the statement, after rows went in, leaves nothing: each case makes one
 * part fail with a trigger, in a database of its own so the triggers touch no other test.
 */
describe.skipIf(!databaseUrl)(
  'appendUpdates failing mid-statement (#218)',
  { timeout: FRESH_DATABASE_TEST_TIMEOUT_MS },
  () => {
    it.each([
      [
        'the third of four inserts',
        `CREATE FUNCTION fail_append() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN IF NEW.update = '\\xdead'::bytea THEN RAISE 'refused row'; END IF; RETURN NEW; END $$;
         CREATE TRIGGER fail_append BEFORE INSERT ON board_updates
           FOR EACH ROW EXECUTE FUNCTION fail_append()`,
      ],
      [
        'the last_seq update, after every insert',
        `CREATE FUNCTION fail_append() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RAISE 'refused last_seq'; END $$;
         CREATE TRIGGER fail_append AFTER UPDATE OF last_seq ON boards
           FOR EACH ROW EXECUTE FUNCTION fail_append()`,
      ],
    ])('rolls back every row and last_seq when %s fails', async (_, trigger) => {
      await withFreshDatabase(databaseUrl as string, async (url) => {
        const fresh = createDb(url);
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        try {
          await migrateDb(fresh);
          const { board } = await createBoardIfAbsent(fresh.db, 'mid', 'Mid');
          await appendUpdates(fresh.db, board.id, [tagged('kept')]);
          const before = (await getBoardBySlug(fresh.db, 'mid')) as typeof board;
          await client.query(trigger);

          await expect(
            appendUpdates(fresh.db, board.id, [
              tagged('one'),
              tagged('two'),
              new Uint8Array([0xde, 0xad]),
              tagged('four'),
            ]),
          ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/^refused/) } });

          const rows = await storedRows(fresh.db, board.id);
          expect(rows.map((r) => Buffer.from(r.update).toString())).toEqual(['kept']);
          const after = (await fresh.db.select().from(boards).where(eq(boards.id, board.id)))[0];
          expect([after?.lastSeq, after?.updatedAt]).toEqual([before.lastSeq, before.updatedAt]);
        } finally {
          await client.end();
          await fresh.close();
        }
      });
    });
  },
);
