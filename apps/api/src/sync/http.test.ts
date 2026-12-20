import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb } from '../db/client';
import { createBoardIfAbsent } from '../db/repository';
import { testDatabaseUrl } from '../db/test-database';
import { addNote, noteTexts } from '../test/board';
import { connect } from '../test/ws';
import { YClient } from '../test/yclient';
import { createSyncServer } from './http';

const databaseUrl = testDatabaseUrl();

/**
 * The rate-limit tests open 61 sockets one after another, each looked up in Postgres:
 * well under a second alone, but past Vitest's 5 s default on a machine shared with
 * other test runs (#205).
 */
describe('WebSocket gateway function server', { timeout: 30_000 }, () => {
  let server: Server | undefined;

  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function listen(env: NodeJS.ProcessEnv) {
    server = createSyncServer(env);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    return `127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('answers plain HTTP with 426 Upgrade Required', async () => {
    const base = await listen({});

    expect((await fetch(`http://${base}/api/sync/room`)).status).toBe(426);
  });

  it('refuses sync upgrades with 503 when no database is configured', async () => {
    const base = await listen({});

    await expect(connect(`ws://${base}/api/sync/room`)).rejects.toThrow('503');
  });

  it.skipIf(!databaseUrl)('syncs two clients through the configured database', async () => {
    const db = createDb(databaseUrl ?? '');
    const slug = `fn-${randomUUID().slice(0, 8)}`;
    await createBoardIfAbsent(db.db, slug, slug);
    await db.close();
    const base = await listen({ DATABASE_URL: databaseUrl });
    const [a, b] = [new YClient(), new YClient()];
    try {
      await a.connect(`ws://${base}/api/sync/${slug}`);
      await b.connect(`ws://${base}/api/sync/${slug}`);

      addNote(a.doc, 'via the function');

      await b.until(() => noteTexts(b.doc).includes('via the function'));
    } finally {
      a.destroy();
      b.destroy();
    }
  });

  it.skipIf(!databaseUrl)('rate-limits by the x-forwarded-for client address', async () => {
    const base = await listen({ DATABASE_URL: databaseUrl });
    const ip = { 'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 250)}` };

    for (let i = 0; i < 60; i++) {
      await expect(connect(`ws://${base}/api/sync/no-such-board`, ip)).rejects.toThrow('404');
    }
    await expect(connect(`ws://${base}/api/sync/no-such-board`, ip)).rejects.toThrow('429');
    await expect(connect(`ws://${base}/api/sync/no-such-board`)).rejects.toThrow('404');
  });

  it.skipIf(!databaseUrl)('ignores the local server’s test limits (#96)', async () => {
    const base = await listen({
      DATABASE_URL: databaseUrl,
      E2E_WS_CONNECTIONS_PER_MINUTE: '1000',
      E2E_WS_SOCKETS_PER_IP: '1000',
    });
    const ip = { 'x-forwarded-for': `203.0.113.${Math.floor(Math.random() * 250)}` };

    for (let i = 0; i < 60; i++) {
      await expect(connect(`ws://${base}/api/sync/no-such-board`, ip)).rejects.toThrow('404');
    }
    await expect(connect(`ws://${base}/api/sync/no-such-board`, ip)).rejects.toThrow('429');
  });

  it.skipIf(!databaseUrl)('checks Origin as the Vercel environment allows (ADR-013)', async () => {
    const base = await listen({
      DATABASE_URL: databaseUrl,
      VERCEL: '1',
      SYNC_ALLOWED_ORIGINS: 'https://listed.example',
      VERCEL_BRANCH_URL: 'nook-git-x-team.vercel.app',
    });
    const join = (headers: Record<string, string>) =>
      connect(`ws://${base}/api/sync/no-such-board`, {
        'x-forwarded-for': `192.0.2.${Math.floor(Math.random() * 250)}`,
        ...headers,
      });

    // Admitted past the origin check: the board lookup answers 404.
    const forwarded = { origin: 'https://nook.example', 'x-forwarded-host': 'nook.example' };
    await expect(join({ ...forwarded, 'x-forwarded-proto': 'https' })).rejects.toThrow('404');
    // The host only counts over the scheme Vercel reports (#227).
    await expect(join(forwarded)).rejects.toThrow('403');
    await expect(join({ ...forwarded, 'x-forwarded-proto': 'http' })).rejects.toThrow('403');
    await expect(join({ origin: 'https://listed.example' })).rejects.toThrow('404');
    await expect(join({ origin: 'https://nook-git-x-team.vercel.app' })).rejects.toThrow('404');
    await expect(join({})).rejects.toThrow('404');
    await expect(join({ origin: 'https://evil.example' })).rejects.toThrow('403');
    await expect(join({ origin: 'http://localhost:5173' })).rejects.toThrow('403');
  });
});
