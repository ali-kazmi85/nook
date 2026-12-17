import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../test/memory-store';
import { recording, type Published } from '../test/buses';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';
import { decodeFrame } from './protocol';

const quiet = () => undefined;

describe('gateway presence PUBLISH coalescing (#52)', () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
  });

  async function instance(store: MemoryStore, options: Partial<GatewayOptions>) {
    const gateway = createSyncGateway({ bus: createMemoryBus(), store, log: quiet, ...options });
    const server = await serveGateway(gateway);
    servers.push(server);
    return `${server.url}/api/sync/room`;
  }

  async function joined(url: string) {
    const c = new YClient();
    clients.push(c);
    await c.connect(url);
    return c;
  }

  /** Two instances on one bus; returns what the first one PUBLISHes. */
  async function twoInstances(firstOptions: Partial<GatewayOptions> = {}) {
    const store = new MemoryStore();
    store.addBoard('room');
    const bus = createMemoryBus();
    const published: Published = [];
    const first = await instance(store, { bus: recording(bus, published), ...firstOptions });
    const second = await instance(store, { bus });
    return { first, second, published };
  }

  const cursorOf = (c: YClient, id: number) =>
    c.awareness.getStates().get(id)?.cursor as { x: number; y: number } | undefined;

  it('PUBLISHes about 10 Hz per board however many cursors move, ending on the latest states', async () => {
    const { first, second, published } = await twoInstances();
    const movers = await Promise.all([1, 2, 3, 4].map(() => joined(first)));
    const watcher = await joined(second);
    const local = await connect(first);
    await settle();
    published.length = 0;
    const before = local.received.length;

    const started = performance.now();
    for (let step = 1; step <= 10; step += 1) {
      for (const mover of movers) {
        mover.awareness.setLocalState({ name: 'Mover', cursor: { x: step, y: step } });
      }
      await settle(20);
    }
    await watcher.until(() => movers.every((m) => cursorOf(watcher, m.doc.clientID)?.x === 10));
    const elapsed = performance.now() - started;

    const presence = published.filter((type) => type === 'awareness').length;
    // 40 frames came in; one PUBLISH per started 100 ms went out, plus the first.
    expect(presence).toBeLessThanOrEqual(Math.ceil(elapsed / 100) + 1);
    expect(presence).toBeLessThan(20);
    // Local sockets still get every frame at once.
    const relayed = local.received
      .slice(before)
      .filter((frame) => decodeFrame(frame)?.type === 'awareness').length;
    expect(relayed).toBe(40);
    local.ws.close();
  });

  it('PUBLISHes a departure still waiting for its interval when the room closes', async () => {
    const { first, second } = await twoInstances({ awarenessPublishMs: 60_000 });
    const watcher = await joined(second);
    const a = new YClient();
    clients.push(a);
    a.awareness.setLocalState({ name: 'Ada', cursor: { x: 1, y: 1 } });
    // Sent on connect: the first PUBLISH of the interval goes out at once.
    await a.connect(first);
    await watcher.until(() => cursorOf(watcher, a.doc.clientID)?.x === 1);
    a.awareness.setLocalState({ name: 'Ada', cursor: { x: 2, y: 2 } });
    await settle();
    expect(cursorOf(watcher, a.doc.clientID)?.x).toBe(1);

    await a.disconnect();

    await watcher.until(() => !watcher.awareness.getStates().has(a.doc.clientID), 1_000);
  });
});
