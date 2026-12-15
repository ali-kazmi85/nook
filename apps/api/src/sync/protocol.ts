import { SyncMessage } from '@nook/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';

/** A decoded inbound frame. Doc updates from sync step 2 and update messages look the same. */
export type Frame =
  | { type: 'sync-step1'; stateVector: Uint8Array }
  | { type: 'doc-update'; update: Uint8Array }
  | { type: 'awareness'; update: Uint8Array }
  | { type: 'query-awareness' }
  | { type: 'heartbeat' };

/** Decodes one gateway frame. Returns null for anything that isn't a known message. */
export function decodeFrame(data: Uint8Array): Frame | null {
  try {
    const decoder = decoding.createDecoder(data);
    switch (decoding.readVarUint(decoder)) {
      case SyncMessage.sync: {
        const step = decoding.readVarUint(decoder);
        const payload = decoding.readVarUint8Array(decoder);
        if (step === messageYjsSyncStep1) return { type: 'sync-step1', stateVector: payload };
        if (step === messageYjsSyncStep2 || step === messageYjsUpdate) {
          return { type: 'doc-update', update: payload };
        }
        return null;
      }
      case SyncMessage.awareness:
        return { type: 'awareness', update: decoding.readVarUint8Array(decoder) };
      case SyncMessage.queryAwareness:
        return { type: 'query-awareness' };
      case SyncMessage.heartbeat:
        return { type: 'heartbeat' };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function frame(write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  write(encoder);
  return encoding.toUint8Array(encoder);
}

export function syncStep1Frame(stateVector: Uint8Array): Uint8Array {
  return frame((e) => {
    encoding.writeVarUint(e, SyncMessage.sync);
    encoding.writeVarUint(e, messageYjsSyncStep1);
    encoding.writeVarUint8Array(e, stateVector);
  });
}

export function syncStep2Frame(update: Uint8Array): Uint8Array {
  return frame((e) => {
    encoding.writeVarUint(e, SyncMessage.sync);
    encoding.writeVarUint(e, messageYjsSyncStep2);
    encoding.writeVarUint8Array(e, update);
  });
}

export function updateFrame(update: Uint8Array): Uint8Array {
  return frame((e) => {
    encoding.writeVarUint(e, SyncMessage.sync);
    encoding.writeVarUint(e, messageYjsUpdate);
    encoding.writeVarUint8Array(e, update);
  });
}

export function awarenessFrame(update: Uint8Array): Uint8Array {
  return frame((e) => {
    encoding.writeVarUint(e, SyncMessage.awareness);
    encoding.writeVarUint8Array(e, update);
  });
}

export const HEARTBEAT_FRAME = Uint8Array.of(SyncMessage.heartbeat);

export interface AwarenessEntry {
  clientId: number;
  clock: number;
  /** The participant's state as JSON; `null` when they left. */
  json: string;
}

/** Decodes a y-protocols awareness update. Returns null if it is malformed. */
export function decodeAwarenessUpdate(update: Uint8Array): AwarenessEntry[] | null {
  try {
    const decoder = decoding.createDecoder(update);
    const entries: AwarenessEntry[] = [];
    for (let n = decoding.readVarUint(decoder); n > 0; n -= 1) {
      entries.push({
        clientId: decoding.readVarUint(decoder),
        clock: decoding.readVarUint(decoder),
        json: decoding.readVarString(decoder),
      });
    }
    return entries;
  } catch {
    return null;
  }
}

/** Encodes awareness entries back into a y-protocols awareness update. */
export function encodeAwarenessEntries(entries: AwarenessEntry[]): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, entries.length);
  for (const { clientId, clock, json } of entries) {
    encoding.writeVarUint(encoder, clientId);
    encoding.writeVarUint(encoder, clock);
    encoding.writeVarString(encoder, json);
  }
  return encoding.toUint8Array(encoder);
}
