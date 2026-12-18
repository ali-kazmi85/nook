import { createObject, getObjectsMap, SyncCloseCode, updateObject } from '@nook/shared';
import { newObjects } from '@nook/shared/test-fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import type * as Y from 'yjs';
import { MemoryStore } from '../test/memory-store';
import { serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus } from './bus';
import { createSyncGateway } from './gateway';

/**
 * Stroke points are immutable once drawn (ADR-002), and the gateway enforces it for
 * clients that skip the helpers (#39): the sender is closed with 4422
 * `invalid-object`, the change is neither stored nor relayed, and everyone else
 * carries on.
 */
describe('sync gateway: stroke points are immutable', () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
  });

  async function room() {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const gateway = createSyncGateway({ bus: createMemoryBus(), store, log: () => undefined });
    const server = await serveGateway(gateway);
    servers.push(server);
    const join = async () => {
      const client = new YClient();
      clients.push(client);
      await client.connect(`${server.url}/api/sync/room`);
      return client;
    };
    return { store, board, join };
  }

  const stroke = { ...newObjects.stroke, pressure: [0.1, 0.5, 0.9] };
  const pointsOf = (doc: Y.Doc, id: string) => getObjectsMap(doc).get(id)?.get('points');
  const xOf = (doc: Y.Doc, id: string) => getObjectsMap(doc).get(id)?.get('x');

  it('closes a client that rewrites stroke points; nothing is stored or relayed', async () => {
    const { store, board, join } = await room();
    const [sender, peer] = [await join(), await join()];
    const id = createObject(sender.doc, stroke);
    await expect.poll(() => pointsOf(peer.doc, id), { timeout: 3_000 }).toEqual(stroke.points);

    // A move still goes through; a raw rewrite of the points does not.
    updateObject(sender.doc, id, { x: 50 });
    await expect.poll(() => xOf(peer.doc, id), { timeout: 3_000 }).toBe(50);
    getObjectsMap(sender.doc).get(id)?.set('points', [0, 0, 40, 40, 80, 80]);

    await expect
      .poll(() => sender.closes, { timeout: 3_000 })
      .toEqual([{ code: SyncCloseCode.updateRejected, reason: 'invalid-object' }]);
    await settle();
    expect(pointsOf(peer.doc, id)).toEqual(stroke.points);
    expect(pointsOf(store.docOf(board.id), id)).toEqual(stroke.points);

    // The other client is unaffected: still connected, and its edits still flow.
    expect(peer.closes).toEqual([]);
    updateObject(peer.doc, id, { rotation: 30 });
    const late = await join();
    await expect
      .poll(() => getObjectsMap(late.doc).get(id)?.get('rotation'), { timeout: 3_000 })
      .toBe(30);
    expect(pointsOf(late.doc, id)).toEqual(stroke.points);
    expect(getObjectsMap(store.docOf(board.id)).get(id)?.get('rotation')).toBe(30);
  });
});
