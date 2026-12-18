import { randomUUID } from 'node:crypto';
import { SyncMessage } from '@nook/shared';
import * as decoding from 'lib0/decoding';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createDb, type DbHandle } from '../db/client';
import { createBoardIfAbsent } from '../db/repository';
import { testDatabaseUrl } from '../db/test-database';
import { localRedisUrl } from '../test/redis';
import { connect, serveGateway, settle, type TestClient, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createRedisBus, decodeBusMessage, type Bus } from './bus';
import { createSyncGateway } from './gateway';
import { decodeControlFrame } from './peers';
import {
  awarenessFrame,
  decodeAwarenessUpdate,
  decodeFrame,
  encodeAwarenessEntries,
  syncStep1Frame,
} from './protocol';
import { boardChannel } from './room';
import { createDbStore } from './store';

const databaseUrl = testDatabaseUrl();
const redisUrl = localRedisUrl();

const ada = { participantId: 'p-ada', name: 'Ada', color: '#4D7958', cursor: { x: 10, y: 20 } };

/**
 * #98 against real Postgres and Redis: separate gateway instances, each with its own
 * Redis connections, like Vercel function instances serving one board.
 */
describe.skipIf(!databaseUrl || !redisUrl)('presence across instances on Redis (#98)', () => {
  let handle: DbHandle;
  let servers: TestServer[] = [];
  let buses: Bus[] = [];
  let clients: YClient[] = [];
  let raws: TestClient[] = [];
  let taps: Redis[] = [];

  beforeAll(() => {
    handle = createDb(databaseUrl ?? '');
  });

  afterAll(() => handle.close());

  afterEach(async () => {
    for (const client of clients) client.destroy();
    for (const raw of raws) raw.ws.terminate();
    for (const tap of taps) tap.disconnect();
    await Promise.all(servers.map((server) => server.close()));
    await Promise.all(buses.map((bus) => bus.close()));
    servers = [];
    buses = [];
    clients = [];
    raws = [];
    taps = [];
  });

  async function instance(
    log: (event: Record<string, unknown>) => void = () => undefined,
    peerReplyTimeoutMs?: number,
  ) {
    const bus = createRedisBus(redisUrl ?? '');
    buses.push(bus);
    const gateway = createSyncGateway({
      bus,
      store: createDbStore(handle.db),
      log,
      ...(peerReplyTimeoutMs !== undefined && { peerReplyTimeoutMs }),
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    return server;
  }

  async function board() {
    const slug = `it-${randomUUID().slice(0, 8)}`;
    const { board } = await createBoardIfAbsent(handle.db, slug, slug);
    return board;
  }

  async function joined(server: TestServer, slug: string, state?: Record<string, unknown>) {
    const c = new YClient();
    clients.push(c);
    if (state) c.awareness.setLocalState(state);
    await c.connect(`${server.url}/api/sync/${slug}`);
    return c;
  }

  async function raw(server: TestServer, slug: string) {
    const client = await connect(`${server.url}/api/sync/${slug}`);
    raws.push(client);
    return client;
  }

  /** Every presence state PUBLISHed on the board's channel, as Redis delivered it. */
  async function tap(boardId: string) {
    const redis = new Redis(redisUrl ?? '');
    taps.push(redis);
    const states: { origin: string; clientId: number; json: string }[] = [];
    redis.on('messageBuffer', (_channel: Buffer, frame: Buffer) => {
      const { origin, data } = decodeBusMessage(frame);
      const control = decodeControlFrame(data);
      const decoded = decodeFrame(data);
      const update =
        control?.type === 'welcome'
          ? control.awareness
          : decoded?.type === 'awareness'
            ? decoded.update
            : null;
      for (const e of (update && decodeAwarenessUpdate(update)) ?? [])
        states.push({ origin, ...e });
    });
    await redis.subscribe(boardChannel(boardId));
    return states;
  }

  const presenceOf = (clientId: number, clock: number, state: unknown) =>
    awarenessFrame(encodeAwarenessEntries([{ clientId, clock, json: JSON.stringify(state) }]));

  it('a joiner on a cold instance has the presence of participants on another before going Live', async () => {
    const { slug } = await board();
    const first = await instance();
    // A third instance on the board keeps the first from being alone, so no catch-up
    // carries its presence: only its welcome does.
    await joined(await instance(), slug);
    const a = await joined(first, slug, ada);
    const bo = await joined(first, slug, {
      ...ada,
      participantId: 'p-bo',
      name: 'Bo',
      color: '#3C6B9A',
    });
    // Waits up to 5 s for replies, so finishing well before shows the replies came.
    const second = await instance(undefined, 5_000);

    const started = performance.now();
    const joiner = await raw(second, slug);
    joiner.ws.send(syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    const step2At = async () => {
      for (;;) {
        const at = joiner.received.findIndex((data) => {
          const decoder = decoding.createDecoder(data);
          return (
            decoding.readVarUint(decoder) === SyncMessage.sync &&
            decoding.readVarUint(decoder) === 1
          );
        });
        if (at >= 0) return at;
        await joiner.waitFor(joiner.received.length + 1);
      }
    };
    const live = await step2At();
    const elapsed = performance.now() - started;

    const before = joiner.received.slice(0, live).flatMap((data) => {
      const frame = decodeFrame(data);
      return frame?.type === 'awareness' ? (decodeAwarenessUpdate(frame.update) ?? []) : [];
    });
    const states = new Map(before.map((e) => [e.clientId, JSON.parse(e.json) as unknown]));
    expect(states.get(a.doc.clientID)).toEqual(ada);
    expect(states.get(bo.doc.clientID)).toMatchObject({ name: 'Bo', color: '#3C6B9A' });
    // A Redis round trip for the hello and welcomes, not the 5 s reply timeout.
    expect(elapsed).toBeLessThan(2_500);
  });

  it("refuses a forged claim on another instance's participant: it never reaches Redis or anyone", async () => {
    const { id, slug } = await board();
    const events: Record<string, unknown>[] = [];
    const first = await instance();
    const second = await instance((event) => events.push(event));
    const published = await tap(id);
    const a = await joined(first, slug, ada);
    const watchers = [await joined(first, slug), await joined(second, slug)];
    for (const w of watchers) await w.until(() => w.awareness.getStates().has(a.doc.clientID));

    const mallory = await raw(second, slug);
    mallory.ws.send(presenceOf(a.doc.clientID, 9_000, { name: 'Mallory' }));
    mallory.ws.send(presenceOf(a.doc.clientID, 9_001, null));
    await settle(300);

    for (const w of watchers) expect(w.awareness.getStates().get(a.doc.clientID)).toEqual(ada);
    expect(
      published.filter((e) => e.clientId === a.doc.clientID && e.json !== JSON.stringify(ada)),
    ).toEqual([]);
    expect(events.filter((e) => e.event === 'awareness_rejected')).toHaveLength(2);
  });

  it('a client that reconnects to another instance shows again on both, without its renewal', async () => {
    const { slug } = await board();
    const [first, second] = [await instance(), await instance()];
    const a = await joined(first, slug, ada);
    const id = a.doc.clientID;
    const watchers = [await joined(first, slug), await joined(second, slug)];
    for (const w of watchers) await w.until(() => w.awareness.getStates().has(id));

    await a.disconnect();
    for (const w of watchers) await w.until(() => !w.awareness.getStates().has(id));
    await a.connect(`${second.url}/api/sync/${slug}`);

    for (const w of watchers) await w.until(() => w.awareness.getStates().has(id), 1_000);
    a.awareness.setLocalStateField('cursor', { x: 5, y: 5 });
    for (const w of watchers) {
      await w.until(
        () => (w.awareness.getStates().get(id)?.cursor as { x: number })?.x === 5,
        1_000,
      );
    }
  });
});
