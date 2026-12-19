import { MAX_TEXT_LENGTH } from '@nook/shared';
import { addNotes } from '@nook/shared/test-fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import { noteTexts } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus } from './bus';
import { createSyncGateway } from './gateway';

/**
 * #175 through the real gateway and sockets: a fast sender's offline backlog, paced at
 * its burst (ADR-011), relayed to a receiver whose link stops reading. The receiver used
 * to pass the slow-consumer cap and be closed with 1013; now it falls behind, and is
 * caught up on the same socket once it reads again.
 */
describe('gateway: a slow receiver of a large backlog (#175)', () => {
  let server: TestServer | undefined;
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await server?.close();
    server = undefined;
    clients = [];
  });

  it('keeps the receiver on its first socket and brings it to the sender’s board', async () => {
    const store = new MemoryStore();
    store.addBoard('room');
    const events: Record<string, unknown>[] = [];
    server = await serveGateway(
      createSyncGateway({
        bus: createMemoryBus(),
        store,
        maxBufferedBytes: 1024 * 1024,
        log: (event) => events.push(event),
      }),
    );
    const url = `${server.url}/api/sync/room`;
    const sender = new YClient({ paced: true });
    const receiver = new YClient();
    clients.push(sender, receiver);
    await sender.connect(url);
    await receiver.connect(url);

    // About 6 MB drawn offline, sent in pieces on the next connect.
    await sender.disconnect();
    addNotes(sender.doc, new Array<number>(600).fill(MAX_TEXT_LENGTH));
    receiver.ws?.pause();
    await sender.connect(url);
    await expect
      .poll(() => events.some((e) => e.event === 'ws_behind'), { timeout: 10_000 })
      .toBe(true);
    await settle(500);

    receiver.ws?.resume();
    await receiver.until(() => noteTexts(receiver.doc).length === 600, 20_000);
    expect(noteTexts(receiver.doc)).toEqual(noteTexts(sender.doc));
    expect(receiver.closes).toEqual([]);
    expect(events.some((e) => e.event === 'ws_caught_up')).toBe(true);
    expect(events.some((e) => e.event === 'ws_slow_consumer')).toBe(false);
  }, 40_000);
});
