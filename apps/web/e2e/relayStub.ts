import { HEARTBEAT_FRAME, SyncMessage } from '@nook/shared';
import { expect, type Browser, type Page, type WebSocketRoute } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as sync from 'y-protocols/sync';
import * as Y from 'yjs';

/**
 * A stand-in for the sync gateway that relays between participants (#177): every page
 * opened through it syncs with one doc held here, and each update or presence frame a
 * page sends reaches the others, as the real gateway relays them. For realtime tests
 * that need test hooks and boards too big to push through the real gateway's limits,
 * without a database. Nothing is stored or validated.
 */
export interface Relay {
  /** The board as the relay holds it: seed it before anyone joins. */
  readonly doc: Y.Doc;
  /** Opens the board in a new browser context, synced through the relay. */
  join(browser: Browser, name: string): Promise<Page>;
}

function syncFrame(write: (encoder: encoding.Encoder) => void): Buffer {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, SyncMessage.sync);
  write(encoder);
  return Buffer.from(encoding.toUint8Array(encoder));
}

export function createRelay(slug: string): Relay {
  const doc = new Y.Doc();
  const sockets = new Set<WebSocketRoute>();

  doc.on('update', (update: Uint8Array, origin: unknown) => {
    const frame = syncFrame((encoder) => sync.writeUpdate(encoder, update));
    for (const socket of sockets) if (socket !== origin) socket.send(frame);
  });

  function receive(socket: WebSocketRoute, message: Buffer): void {
    const decoder = decoding.createDecoder(new Uint8Array(message));
    const type = decoding.readVarUint(decoder);
    if (type === SyncMessage.heartbeat) {
      socket.send(Buffer.from(HEARTBEAT_FRAME));
    } else if (type === SyncMessage.awareness) {
      for (const other of sockets) if (other !== socket) other.send(message);
    } else if (type === SyncMessage.sync) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, SyncMessage.sync);
      // Updates apply with the socket as origin, so they go to everyone else.
      const kind = sync.readSyncMessage(decoder, encoder, doc, socket);
      if (encoding.length(encoder) > 1) socket.send(Buffer.from(encoding.toUint8Array(encoder)));
      // As the gateway does: its own step 1 after answering the page's, so the page
      // knows what the relay lacks and sends its changes.
      if (kind === sync.messageYjsSyncStep1) {
        socket.send(syncFrame((frame) => sync.writeSyncStep1(frame, doc)));
      }
    }
  }

  return {
    doc,
    async join(browser, name) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.routeWebSocket(/\/api\/sync\//, (socket) => {
        sockets.add(socket);
        socket.onMessage((message) => {
          if (typeof message !== 'string') receive(socket, message);
        });
        socket.onClose(() => sockets.delete(socket));
      });
      await context.route('**/api/boards/*', (route) =>
        route.fulfill({ json: { slug, displayName: slug } }),
      );
      const page = await context.newPage();
      await page.addInitScript(
        (display) => sessionStorage.setItem('nook:display-name', display),
        name,
      );
      await page.goto(`/b/${slug}`);
      await expect(page.getByRole('banner').getByRole('status')).toHaveText('Live');
      return page;
    },
  };
}
