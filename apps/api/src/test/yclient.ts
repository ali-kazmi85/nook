import {
  MAX_MESSAGE_BYTES,
  splitDocUpdate,
  splitStateAsUpdate,
  SyncMessage,
  UploadQueue,
} from '@nook/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import {
  messageYjsSyncStep1,
  messageYjsSyncStep2,
  messageYjsUpdate,
  readSyncMessage,
  writeSyncStep1,
  writeUpdate,
} from 'y-protocols/sync';
import WebSocket from 'ws';
import * as Y from 'yjs';

const REMOTE = Symbol('remote');

/**
 * A headless Yjs client speaking the gateway protocol the way the browser's sync
 * provider will: sync step 1 on open, updates as they happen, awareness relayed.
 * It keeps its doc across connections, so edits made while disconnected are sent
 * on the next connect (the server's step 1 asks for them).
 *
 * With `paced`, it sends its doc frames as the browser's provider does (ADR-011): in
 * order through an `UploadQueue`, and in pieces when one would pass 1 MB.
 */
export class YClient {
  readonly doc = new Y.Doc();
  readonly awareness = new Awareness(this.doc);
  ws: WebSocket | null = null;
  /** Close codes of every connection so far. */
  readonly closes: { code: number; reason: string }[] = [];
  /** Bytes of doc frames sent on the current connection. */
  docBytesSent = 0;
  private syncedResolve: (() => void) | null = null;
  private readonly waiters = new Set<() => void>();
  private uploads: UploadQueue | null = null;

  constructor(private readonly options: { paced?: boolean } = {}) {
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE) return;
      if (!this.options.paced) {
        this.send(frame(SyncMessage.sync, (e) => writeUpdate(e, update)));
        return;
      }
      const pieces = fits(update) ? [update] : splitDocUpdate(this.doc, update);
      for (const piece of pieces) this.uploads?.push(piece);
    });
    this.awareness.on('update', ({ added, updated, removed }: AwarenessChange, origin: unknown) => {
      if (origin !== 'local') return;
      const changed = [...added, ...updated, ...removed];
      this.send(
        frame(SyncMessage.awareness, (e) =>
          encoding.writeVarUint8Array(e, encodeAwarenessUpdate(this.awareness, changed)),
        ),
      );
    });
  }

  /** Connects and resolves once the server has answered our sync step 1, or closed first. */
  async connect(url: string): Promise<void> {
    const ws = new WebSocket(url);
    ws.binaryType = 'nodebuffer';
    this.ws = ws;
    this.docBytesSent = 0;
    const uploads = this.options.paced
      ? new UploadQueue(({ update, step2 }) => {
          const data = frame(SyncMessage.sync, (e) => {
            encoding.writeVarUint(e, step2 ? messageYjsSyncStep2 : messageYjsUpdate);
            encoding.writeVarUint8Array(e, update);
          });
          if (this.ws !== ws) return;
          this.docBytesSent += data.byteLength;
          this.send(data);
        })
      : null;
    this.uploads = uploads;
    const synced = new Promise<void>((resolve) => (this.syncedResolve = resolve));
    ws.on('message', (data: Buffer) => this.receive(new Uint8Array(data)));
    ws.on('close', (code, reason) => {
      uploads?.clear();
      this.closes.push({ code, reason: reason.toString() });
      // A socket refused before it synced: `closes` says why.
      this.syncedResolve?.();
      this.syncedResolve = null;
      if (this.ws === ws) this.ws = null;
      this.wake();
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.once('error', reject);
    });
    this.send(frame(SyncMessage.sync, (e) => writeSyncStep1(e, this.doc)));
    const state = this.awareness.getLocalState();
    if (state !== null) {
      this.send(
        frame(SyncMessage.awareness, (e) =>
          encoding.writeVarUint8Array(
            e,
            encodeAwarenessUpdate(this.awareness, [this.doc.clientID]),
          ),
        ),
      );
    }
    await synced;
  }

  /** Closes the current connection and waits for it to end. */
  async disconnect(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    const closed = new Promise((resolve) => ws.once('close', resolve));
    ws.close();
    await closed;
  }

  /** Resolves once `predicate` holds, re-checking after every received frame or close. */
  async until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for condition');
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, 50);
        this.waiters.add(wake);
      });
    }
  }

  destroy(): void {
    this.ws?.terminate();
    this.awareness.destroy();
    this.doc.destroy();
  }

  private send(data: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
  }

  private receive(data: Uint8Array): void {
    const decoder = decoding.createDecoder(data);
    const type = decoding.readVarUint(decoder);
    if (
      type === SyncMessage.sync &&
      this.uploads &&
      decoding.peekVarUint(decoder) === messageYjsSyncStep1
    ) {
      decoding.readVarUint(decoder);
      const stateVector = decoding.readVarUint8Array(decoder);
      const update = Y.encodeStateAsUpdate(this.doc, stateVector);
      if (fits(update)) this.uploads.push(update, true);
      else for (const piece of splitStateAsUpdate(this.doc, stateVector)) this.uploads.push(piece);
    } else if (type === SyncMessage.sync) {
      const reply = encoding.createEncoder();
      encoding.writeVarUint(reply, SyncMessage.sync);
      const step = readSyncMessage(decoder, reply, this.doc, REMOTE);
      if (encoding.length(reply) > 1) this.send(encoding.toUint8Array(reply));
      if (step === messageYjsSyncStep2) {
        this.syncedResolve?.();
        this.syncedResolve = null;
      }
    } else if (type === SyncMessage.awareness) {
      applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), REMOTE);
    }
    this.wake();
  }

  private wake(): void {
    for (const wake of [...this.waiters]) wake();
  }
}

interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}

/** Whether a sync frame carrying `update` fits in the gateway's 1 MB limit, header included. */
function fits(update: Uint8Array): boolean {
  return update.byteLength + 8 <= MAX_MESSAGE_BYTES;
}

function frame(type: number, write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, type);
  write(encoder);
  return encoding.toUint8Array(encoder);
}
