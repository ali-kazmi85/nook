import { HEARTBEAT_FRAME, SyncMessage } from '@nook/shared';
import type { Page, WebSocketRoute } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as sync from 'y-protocols/sync';
import * as Y from 'yjs';

/**
 * A stand-in for the sync gateway, for tests that mock the boards API and so have no
 * real board to sync with. It completes the handshake (the board goes Live) and
 * answers heartbeats, but keeps nothing: every handshake is answered from an empty
 * doc, so what a test reads back comes from the page alone (its IndexedDB cache).
 * It also keeps those tests off the real gateway's per-IP connection limits.
 */
export interface GatewayStub {
  /** Every socket the page opened, in order. */
  readonly sockets: StubSocket[];
  /** Stops answering on the sockets open now, like a connection that died silently. */
  silence(): void;
}

export interface StubSocket {
  readonly route: WebSocketRoute;
  silent: boolean;
  /** The code the page closed it with; null while open. */
  closedWith: number | undefined | null;
}

function answer(frame: Buffer): Uint8Array | null {
  const decoder = decoding.createDecoder(new Uint8Array(frame));
  const type = decoding.readVarUint(decoder);
  if (type === SyncMessage.heartbeat) return HEARTBEAT_FRAME;
  if (type !== SyncMessage.sync) return null;
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, SyncMessage.sync);
  sync.readSyncMessage(decoder, encoder, new Y.Doc(), 'client');
  return encoding.length(encoder) > 1 ? encoding.toUint8Array(encoder) : null;
}

/** Routes the page's sync sockets to a stub gateway. Call before the board opens. */
export async function stubGateway(page: Page): Promise<GatewayStub> {
  const sockets: StubSocket[] = [];
  await page.routeWebSocket(/\/api\/sync\//, (route) => {
    const socket: StubSocket = { route, silent: false, closedWith: null };
    sockets.push(socket);
    route.onMessage((message) => {
      if (socket.silent || typeof message === 'string') return;
      const reply = answer(message);
      if (reply) route.send(Buffer.from(reply));
    });
    route.onClose((code) => {
      socket.closedWith = code;
    });
  });
  return {
    sockets,
    silence() {
      for (const socket of sockets) socket.silent = true;
    },
  };
}
