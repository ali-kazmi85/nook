import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb } from './db/client';
import { createBoardIfAbsent } from './db/repository';
import { testDatabaseUrl } from './db/test-database';
import { localRedisUrl } from './test/redis';
import { CHILD_TEST_TIMEOUT_MS } from './test/run-node';
import { connect, type TestClient } from './test/ws';

const apiDir = fileURLToPath(new URL('..', import.meta.url));
const databaseUrl = testDatabaseUrl();
const redisUrl = localRedisUrl();

/**
 * The local Redis on a database no other test uses, emptied: the server counts every
 * socket under 127.0.0.1, which other suites' limiters (database 0) and this test's
 * last run, within the minute, would otherwise share. The flush empties database 7 of
 * whatever local Redis `REDIS_URL` points at, a developer's own included: keep nothing
 * there.
 */
async function ownRedisDatabase(url: string): Promise<string> {
  const own = new URL(url);
  own.pathname = '/7';
  const redis = new Redis(own.href);
  await redis.flushdb();
  await redis.quit();
  return own.href;
}

/**
 * The local API server (`server.ts`, what the e2e suite starts) with only the given env
 * (plus PATH), never the caller's database or Redis URLs. On an ephemeral port.
 */
function startServer(env: Record<string, string>): ChildProcess & { output: () => string } {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: apiDir,
    env: { PATH: process.env.PATH ?? '', API_PORT: '0', API_HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  return Object.assign(child, { output: () => output });
}

async function listeningPort(server: ReturnType<typeof startServer>): Promise<number> {
  for (;;) {
    const match = /"event":"api_listening","port":(\d+)/.exec(server.output());
    if (match) return Number(match[1]);
    if (server.exitCode !== null) throw new Error(`the API exited:\n${server.output()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Each test boots the API in a child (`node --import tsx`, which compiles the server on
 * the way), which can take many seconds on a loaded machine (#205): the same budget as
 * the other CLI tests. The raised-limits tests also open 82 sockets on top.
 */
const RAISED_LIMITS_TIMEOUT_MS = CHILD_TEST_TIMEOUT_MS + 30_000;

describe('local API server: test gateway limits (#96)', { timeout: CHILD_TEST_TIMEOUT_MS }, () => {
  let server: ReturnType<typeof startServer> | undefined;
  const clients: TestClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) client.ws.terminate();
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await once(server, 'exit');
    }
    server = undefined;
  });

  it.each([
    [{ E2E_WS_SOCKETS_PER_IP: 'lots' }, 'E2E_WS_SOCKETS_PER_IP must be an integer'],
    [{ E2E_WS_CONNECTIONS_PER_MINUTE: '0' }, 'E2E_WS_CONNECTIONS_PER_MINUTE must be an integer'],
    [{ E2E_WS_SOCKETS_PER_IP: '64', VERCEL: '1' }, 'must not be set on Vercel'],
  ])('refuses to start on %j', async (env, message) => {
    const started = startServer(env);
    server = started;
    const outcome = await Promise.race([
      once(started, 'close').then(() => 'exited'),
      listeningPort(started).then(() => 'listening'),
    ]);

    expect(outcome).toBe('exited');
    expect(started.exitCode).not.toBe(0);
    expect(started.output()).toContain(message);
    expect(started.output()).not.toContain('api_listening');
  });

  /** Opens a socket that stays open, or says why the server refused it. */
  async function open(url: string): Promise<string> {
    return connect(url).then(
      (client) => {
        clients.push(client);
        return 'open';
      },
      (error: Error) => error.message,
    );
  }

  /** One IP past the production limits, and still held to the raised ones. */
  async function raisedLimits(database: string, redis?: string) {
    const db = createDb(database);
    const slug = `limits-${randomUUID().slice(0, 8)}`;
    await createBoardIfAbsent(db.db, slug, slug);
    await db.close();
    server = startServer({
      DATABASE_URL: database,
      ...(redis ? { REDIS_URL: redis } : {}),
      E2E_WS_SOCKETS_PER_IP: '20',
      E2E_WS_CONNECTIONS_PER_MINUTE: '100',
    });
    const base = `ws://127.0.0.1:${await listeningPort(server)}/api/sync`;
    expect(server.output()).toContain(
      '"event":"gateway_test_limits","maxSocketsPerIp":20,"connectionsPerMinute":100',
    );

    // 80 connections in all within the minute: more than the production 60. These come
    // first: a refused upgrade holds its socket slot until the server sees its socket
    // close, which can be after the client has its 404 and connects again. Behind 18 open
    // sockets, two such slots made a 429 (#205). Ahead of them, one slot still held when
    // the 20th socket opens refuses it: still a race, only a far narrower one, until the
    // gateway gives a refused upgrade's slot back at once (#304).
    for (let i = 0; i < 62; i++) {
      await expect(connect(`${base}/no-such-board`)).rejects.toThrow('404');
    }
    // 18 open sockets: more than the production 16.
    for (let i = 0; i < 18; i++) expect(await open(`${base}/${slug}`)).toBe('open');
    // The raised socket limit still holds: 20 open at most.
    expect([await open(`${base}/${slug}`), await open(`${base}/${slug}`)]).toEqual([
      'open',
      'open',
    ]);
    await expect(connect(`${base}/${slug}`)).rejects.toThrow('429');
  }

  it.skipIf(!databaseUrl)(
    'lets one IP past the production limits when they are raised (in-process limits)',
    () => raisedLimits(databaseUrl ?? ''),
    RAISED_LIMITS_TIMEOUT_MS,
  );

  it.skipIf(!databaseUrl || !redisUrl)(
    'lets one IP past the production limits when they are raised (Redis limits and slots)',
    async () => raisedLimits(databaseUrl ?? '', await ownRedisDatabase(redisUrl ?? '')),
    RAISED_LIMITS_TIMEOUT_MS,
  );
});
