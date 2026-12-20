import { randomUUID } from 'node:crypto';
import { createBoardResponseSchema, boardSchema } from '@nook/shared';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { createDb, type DbHandle } from '../db/client';
import { testDatabaseUrl } from '../db/test-database';
import { nodeClientIp } from '../http/client-ip';
import {
  BOARD_CREATIONS_PER_IP,
  createCommandRedis,
  createRateLimiterOn,
  quitRedis,
  REST_REQUESTS_PER_IP,
} from '../rate-limit';
import { localRedisUrl } from '../test/redis';
import { createDbDirectory } from './directory';
import type { BoardsDeps } from './routes';

const databaseUrl = testDatabaseUrl();
const redisUrl = localRedisUrl();

/**
 * The limiters' Redis connection as production makes it, but ready before any test and
 * with no command timeout of its own. A hit that falls back to the in-process limiter
 * (the connection not up yet, or a command past production's 250 ms on a busy machine)
 * counts apart from the hits Redis holds, so the limit test would let a 21st creation
 * through (#205).
 */
async function limiterRedis(): Promise<Redis | null> {
  if (!redisUrl) return null;
  const redis = createCommandRedis(redisUrl);
  redis.options.commandTimeout = 30_000;
  await new Promise((resolve) => redis.once('ready', resolve));
  return redis;
}

describe.skipIf(!databaseUrl)('boards API (Postgres, Redis limits when local)', () => {
  let db: DbHandle;
  let redis: Redis | null;
  let deps: BoardsDeps;

  beforeAll(async () => {
    db = createDb(databaseUrl ?? '');
    redis = await limiterRedis();
    deps = {
      directory: createDbDirectory(db.db),
      requestLimiter: createRateLimiterOn(redis, REST_REQUESTS_PER_IP, `rest-${randomUUID()}`),
      creationLimiter: createRateLimiterOn(
        redis,
        BOARD_CREATIONS_PER_IP,
        `board_create-${randomUUID()}`,
      ),
      clientIp: nodeClientIp(true),
    };
  });

  const app = createApp({ version: 'test', boards: () => deps });
  const post = (name: string, ip = '192.0.2.10') =>
    app.request('/api/boards', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `${ip}, 10.0.0.1` },
      body: JSON.stringify({ name }),
    });
  const get = (slug: string) =>
    app.request(`/api/boards/${slug}`, { headers: { 'x-forwarded-for': '192.0.2.10' } });

  afterAll(async () => {
    await Promise.allSettled([
      deps.requestLimiter.close(),
      deps.creationLimiter.close(),
      db.close(),
    ]);
    if (redis) await quitRedis(redis);
  });

  it('creates a new board, then resolves case and spacing variants to it', async () => {
    const id = randomUUID().slice(0, 8);

    const first = createBoardResponseSchema.parse(await (await post(`Team ${id}`)).json());
    const again = createBoardResponseSchema.parse(await (await post(`  TEAM   ${id} `)).json());
    const lookup = boardSchema.parse(await (await get(`team-${id}`)).json());

    expect(first).toEqual({ slug: `team-${id}`, displayName: `Team ${id}`, created: true });
    expect(again).toEqual({ ...first, created: false });
    expect(lookup).toEqual({ slug: `team-${id}`, displayName: `Team ${id}` });
  });

  it('creates exactly one board when the same new name races', async () => {
    const id = randomUUID().slice(0, 8);

    const results = await Promise.all(
      ['Race', 'race', 'RACE', ' race ', 'Race'].map(async (word, i) =>
        createBoardResponseSchema.parse(
          await (await post(`${word} ${id}`, `192.0.2.${100 + i}`)).json(),
        ),
      ),
    );

    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.slug))).toEqual(new Set([`race-${id}`]));
  });

  it('refuses the 21st creation in a minute from one IP', async () => {
    const ip = `198.18.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;
    const id = randomUUID().slice(0, 8);

    for (let i = 1; i <= 20; i++) expect((await post(`${id} ${i}`, ip)).status).toBe(201);
    const refused = await post(`${id} 21`, ip);

    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
    expect((await get(`${id}-21`)).status).toBe(404);
  });
});
