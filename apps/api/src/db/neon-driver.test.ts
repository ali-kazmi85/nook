import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { randomUUID } from 'node:crypto';
import { neonConfig } from '@neondatabase/serverless';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { eq, sql } from 'drizzle-orm';
import { createDb, type DbHandle } from './client';
import { boardSnapshots } from './schema';
import {
  appendUpdate,
  appendUpdates,
  compact,
  createBoardIfAbsent,
  loadBoardState,
} from './repository';
import { migrateDb } from './migrate';
import {
  appliedMigrations,
  holdSnapshotsTableLock,
  journalMigrations,
  migrateToInit,
  previousGenerationColumns,
  FRESH_DATABASE_TEST_TIMEOUT_MS,
  GIVE_UP_WITHIN_MS,
  settleWithin,
  testDatabaseUrl,
  withFreshDatabase,
} from './test-database';
import { stressCompaction, stressContent } from '../test/compaction-stress';
import { ServerMessageCounter } from '../test/pg-wire';

const databaseUrl = testDatabaseUrl();

/**
 * A stand-in for Neon's WebSocket proxy: relays each WebSocket connection to the
 * TCP address in its `?address=` query, which is all the Neon driver needs to
 * speak the Postgres protocol to the local test database. `counters` gets one counter
 * per connection, of what the database sends back (round trips, #218).
 */
function startWsProxy(counters: ServerMessageCounter[]): Promise<Server> {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, req) => {
    const address = new URL(req.url ?? '', 'http://proxy').searchParams.get('address') ?? '';
    const [host, port] = address.split(':');
    const tcp = connect(Number(port), host);
    const counter = new ServerMessageCounter();
    counters.push(counter);
    tcp.on('data', (chunk: Buffer) => {
      counter.feed(chunk);
      socket.send(chunk);
    });
    tcp.on('close', () => socket.close());
    tcp.on('error', () => socket.close());
    socket.on('message', (data) => tcp.write(data as Buffer));
    socket.on('close', () => tcp.end());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/**
 * Every query goes through the WebSocket relay above, in this process, and the first
 * test opens the pool's connections: a fraction of a second alone, past Vitest's 5 s
 * default when other test runs share the machine (#205). The migrator tests also create
 * a database of their own.
 */
describe.skipIf(!databaseUrl)(
  'Neon serverless driver (via a local WebSocket proxy)',
  { timeout: FRESH_DATABASE_TEST_TIMEOUT_MS },
  () => {
    let proxy: Server;
    let handle: DbHandle;
    const counters: ServerMessageCounter[] = [];
    /** Messages of `type` the database sent so far, over every connection. */
    const count = (type: string) => counters.reduce((sum, c) => sum + c.count(type), 0);

    beforeAll(async () => {
      proxy = await startWsProxy(counters);
      const { port } = proxy.address() as AddressInfo;
      neonConfig.wsProxy = `127.0.0.1:${port}/v2`;
      neonConfig.useSecureWebSocket = false;
      neonConfig.pipelineConnect = false;
      handle = createDb(databaseUrl as string, 'neon');
    });

    afterAll(async () => {
      await handle?.close();
      proxy?.closeAllConnections();
      await new Promise((resolve) => proxy?.close(resolve));
    });

    it('round-trips bytea updates and snapshots byte for byte', async () => {
      expect(handle.driver).toBe('neon');
      const { board } = await createBoardIfAbsent(handle.db, `neon-${randomUUID()}`, 'Neon');
      const doc = new Y.Doc();
      const updates: Uint8Array[] = [];
      doc.on('update', (u: Uint8Array) => updates.push(u));
      doc.getText('scratch').insert(0, 'héllo ✏️ wörld');
      doc.getMap('meta').set('title', 'Neon');
      // A view into a larger buffer: the driver must send only the viewed bytes.
      const last = updates.at(-1) as Uint8Array;
      const view = new Uint8Array(new ArrayBuffer(last.length + 16), 8, last.length);
      view.set(last);
      updates[updates.length - 1] = view;

      for (const u of updates) await appendUpdate(handle.db, board.id, u);

      const rows = await handle.db.query.boardUpdates.findMany({
        where: (u, { eq }) => eq(u.boardId, board.id),
        orderBy: (u, { asc }) => asc(u.seq),
      });
      expect(rows.map((r) => Array.from(r.update))).toEqual(updates.map((u) => Array.from(u)));
      expect(rows[0]?.update).toBeInstanceOf(Uint8Array);

      expect(await compact(handle.db, board.id)).toEqual({
        rows: updates.length,
        corrupt: [],
        corruptSnapshot: null,
      });
      const state = await loadBoardState(handle.db, board.id);
      expect(state.seq).toBe(rows.at(-1)?.seq);
      const loaded = new Y.Doc();
      Y.applyUpdate(loaded, state.update);
      expect(loaded.getText('scratch').toString()).toBe('héllo ✏️ wörld');
      expect(Y.encodeStateAsUpdate(loaded)).toEqual(Y.encodeStateAsUpdate(doc));
    });

    it('stores a batch in one round trip and one statement (#218)', async () => {
      const { board } = await createBoardIfAbsent(handle.db, `neon-${randomUUID()}`, 'Neon');
      const measure = async (run: () => Promise<unknown>) => {
        const before = { z: count('Z'), c: count('C'), n: counters.length };
        await run();
        return {
          roundTrips: count('Z') - before.z,
          statements: count('C') - before.c,
          connections: counters.length - before.n,
          inStep: counters.every((c) => c.inStep()),
        };
      };
      // The counter sees each statement of a transaction as a round trip.
      expect(
        await measure(() =>
          handle.db.transaction(async (tx) => {
            await tx.execute(sql`SELECT 1`);
            await tx.execute(sql`SELECT 2`);
            await tx.execute(sql`SELECT 3`);
          }),
        ),
      ).toEqual({ roundTrips: 5, statements: 5, connections: 0, inStep: true });
      const batch = [new Uint8Array([1, 2]), new Uint8Array([0, 0x5c, 0x27]), new Uint8Array([3])];

      expect(await measure(() => appendUpdates(handle.db, board.id, batch, 'neon'))).toEqual({
        roundTrips: 1,
        statements: 1,
        connections: 0,
        inStep: true,
      });
      const rows = await handle.db.query.boardUpdates.findMany({
        where: (u, { eq }) => eq(u.boardId, board.id),
        orderBy: (u, { asc }) => asc(u.seq),
      });
      expect(rows.map((r) => [Array.from(r.update), r.origin])).toEqual(
        batch.map((u) => [Array.from(u), 'neon']),
      );
    });

    it('rebuilds a corrupt snapshot from its previous generation (#143)', async () => {
      const { board } = await createBoardIfAbsent(handle.db, `neon-${randomUUID()}`, 'Neon');
      const doc = new Y.Doc();
      const appended: Promise<number>[] = [];
      doc.on('update', (u: Uint8Array) => void appended.push(appendUpdate(handle.db, board.id, u)));
      const edit = async (text: string) => {
        doc.getText('scratch').insert(0, text);
        await Promise.all(appended);
      };
      await edit('généré ');
      await compact(handle.db, board.id);
      await edit('deux ');
      await compact(handle.db, board.id);
      await edit('trois ');
      await handle.db
        .update(boardSnapshots)
        .set({ state: new Uint8Array([0xff, 0x00, 0xff]) })
        .where(eq(boardSnapshots.boardId, board.id));

      const state = await loadBoardState(handle.db, board.id);
      expect(state.corruptSnapshot).not.toBeNull();
      expect((await compact(handle.db, board.id)).corruptSnapshot).toBe(state.corruptSnapshot);
      for (const update of [state.update, (await loadBoardState(handle.db, board.id)).update]) {
        const loaded = new Y.Doc();
        Y.applyUpdate(loaded, update);
        expect(loaded.getText('scratch').toString()).toBe('trois deux généré ');
      }
    });

    it('holds the per-board lock across a transaction: concurrent writers and compactions lose nothing (#23)', async () => {
      const { expected, loaded, compactionsDuringWrites } = await stressCompaction(handle.db, {
        perWriter: 200,
      });

      expect(compactionsDuringWrites).toBeGreaterThan(1);
      expect(stressContent(loaded)).toEqual(stressContent(expected));
      expect(Y.encodeStateVector(loaded)).toEqual(Y.encodeStateVector(expected));
    }, 120_000);

    it('migrates a fresh database through the Neon migrator, with a concurrent run', async () => {
      await withFreshDatabase(databaseUrl as string, async (url) => {
        const fresh = createDb(url, 'neon');
        try {
          await Promise.all([migrateDb(fresh), migrateDb(fresh)]);
        } finally {
          await fresh.close();
        }
        expect(await appliedMigrations(url)).toBe(journalMigrations());
      });
    });
    it('gives up on a migration blocked by a table lock through the Neon migrator (#51)', async () => {
      await withFreshDatabase(databaseUrl as string, async (url) => {
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        const fresh = createDb(url, 'neon');
        try {
          await migrateToInit(client);
          const blocker = await holdSnapshotsTableLock(url);
          try {
            await expect(
              settleWithin(migrateDb(fresh, { ddlLockTimeoutMs: 300 }), GIVE_UP_WITHIN_MS),
            ).rejects.toThrow(
              'a migration waited over 300 ms for a table lock another session holds',
            );
          } finally {
            await blocker.end();
          }
          expect(await previousGenerationColumns(client)).toEqual([]);
          await migrateDb(fresh);
          expect(await appliedMigrations(url)).toBe(journalMigrations());
        } finally {
          await fresh.close();
          await client.end();
        }
      });
    });
  },
);
