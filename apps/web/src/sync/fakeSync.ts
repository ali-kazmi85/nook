import { SyncMessage } from '@nook/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import type * as Y from 'yjs';
import type { SyncEnvironment, SyncSocket } from './syncProvider';

/** Test doubles for the sync provider's socket and browser environment. */

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

export class FakeSocket extends EventTarget implements SyncSocket {
  binaryType: BinaryType = 'blob';
  readyState = CONNECTING;
  sent: Uint8Array[] = [];
  closedWith: number | undefined | null = null;

  constructor(readonly url: string) {
    super();
  }

  send(data: Uint8Array): void {
    this.sent.push(data);
  }

  /** Like a dead connection: no `close` event until `fireClose`. */
  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 2;
  }

  open(): void {
    this.readyState = OPEN;
    this.dispatchEvent(new Event('open'));
  }

  receive(data: Uint8Array): void {
    const buffer = data.slice().buffer;
    this.dispatchEvent(new MessageEvent('message', { data: buffer }));
  }

  fireClose(code = 1006, reason = ''): void {
    this.readyState = CLOSED;
    const event = new Event('close') as Event & { code: number; reason: string };
    event.code = code;
    event.reason = reason;
    this.dispatchEvent(event);
  }

  /** Message types of the frames sent so far. */
  types(): number[] {
    return this.sent.map((frame) => decoding.readVarUint(decoding.createDecoder(frame)));
  }

  /** How many doc updates (sync messages of the update kind) were sent. */
  updates(): number {
    return this.sent.filter((frame) => {
      const decoder = decoding.createDecoder(frame);
      return (
        decoding.readVarUint(decoder) === SyncMessage.sync &&
        decoding.readVarUint(decoder) === syncProtocol.messageYjsUpdate
      );
    }).length;
  }
}

export class FakeEnvironment implements SyncEnvironment {
  online = true;
  handlers: Parameters<SyncEnvironment['watch']>[0] | null = null;
  isOnline = () => this.online;
  watch(handlers: Parameters<SyncEnvironment['watch']>[0]) {
    this.handlers = handlers;
    return () => {
      this.handlers = null;
    };
  }
  goOffline() {
    this.online = false;
    this.handlers?.offline();
  }
  goOnline() {
    this.online = true;
    this.handlers?.online();
  }
}

export function syncFrame(write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, SyncMessage.sync);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

/** Applies every sync frame the client sent to `doc`, as the gateway would. */
export function applySent(socket: FakeSocket, doc: Y.Doc): void {
  for (const frame of socket.sent) {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== SyncMessage.sync) continue;
    syncProtocol.readSyncMessage(decoder, encoding.createEncoder(), doc, 'client');
  }
}
