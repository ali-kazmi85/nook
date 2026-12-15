import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryBus } from '../sync/bus';
import { createSyncGateway, type GatewayOptions } from '../sync/gateway';
import { MemoryStore } from '../test/memory-store';
import { serveGateway, type TestServer } from '../test/ws';
import { syncUrl } from './client';
import { runFanout } from './fanout';
import { runRotate } from './rotate';

describe('spike runners against a local gateway', () => {
  let server: TestServer | undefined;
  const store = new MemoryStore();
  const room = store.addBoard('spike-board').slug;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  async function baseUrl(options: Partial<GatewayOptions> = {}) {
    server = await serveGateway(
      createSyncGateway({ bus: createMemoryBus(), store, log: () => undefined, ...options }),
    );
    return server.url.replace(/^ws:/, 'http:');
  }

  it('builds ws/wss sync URLs from the deployment origin', () => {
    expect(syncUrl({ baseUrl: 'https://nook.example' }, 'a-b')).toBe(
      'wss://nook.example/api/sync/a-b',
    );
    expect(syncUrl({ baseUrl: 'http://127.0.0.1:3001/' }, 'r')).toBe(
      'ws://127.0.0.1:3001/api/sync/r',
    );
  });

  it('measures full delivery with no duplicates', async () => {
    const result = await runFanout({
      baseUrl: await baseUrl(),
      clients: 5,
      messagesPerClient: 3,
      intervalMs: 5,
      settleMs: 50,
      room,
    });

    expect(result.connected).toBe(5);
    expect(result.expected).toBe(5 * 4 * 3);
    expect(result.delivered).toBe(result.expected);
    expect(result.deliveryRate).toBe(1);
    expect(result.duplicates).toBe(0);
    expect(result.latencyMs.count).toBe(60);
    expect(Object.values(result.instances)).toEqual([5]);
  });

  it('observes the 4000 rotate close and a working reconnect', async () => {
    const result = await runRotate({
      baseUrl: await baseUrl({ rotateAfterMs: 200 }),
      timeoutMs: 2_000,
      probeEveryMs: 20,
      room,
    });

    expect(result.closeCode).toBe(4000);
    expect(result.closeReason).toBe('rotate');
    expect(result.connectedMs).toBeGreaterThanOrEqual(180);
    expect(result.hold.probesSent).toBeGreaterThan(0);
    expect(result.hold.probesDelivered).toBeGreaterThan(0);
    expect(result.hold.lastDeliveredMs).not.toBeNull();
    expect(result.hold.pongs).toBeGreaterThan(0);
    expect(result.hold.watcherCloseCode).toBe(4000);
    expect(result.reconnectMs).not.toBeNull();
    expect(result.deliveredAfterReconnect).toBe(true);
  });

  it('reports a timeout when the server never closes', async () => {
    const result = await runRotate({
      baseUrl: await baseUrl(),
      timeoutMs: 50,
      probeEveryMs: 0,
      room,
    });

    expect(result.closeCode).toBeNull();
    expect(result.connectedMs).toBeNull();
    expect(result.hold.probesSent).toBe(0);
    expect(result.deliveredAfterReconnect).toBe(false);
  });
});
