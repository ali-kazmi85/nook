import { MAX_MESSAGE_BYTES, splitStateAsUpdate } from '@nook/shared';
import * as Y from 'yjs';
import { syncStep2Frame, updateFrame } from './protocol';

/**
 * The frames answering a sync step 1 from a client at `stateVector` (#152). A browser
 * fires `message` only once a whole frame has arrived, so a 20 MB step 2 on a slow link
 * is 30 s and more without a sign of life, and the client's heartbeat (ADR-003 point 7)
 * gave up on it. So a step 2 whose frame would pass the 1 MB message limit goes in
 * pieces cut like a client's (ADR-011): every piece but the last as a sync update, the
 * last as the step 2, after which the client counts as synced. Each piece that arrives
 * resets the client's watchdog, and a download that stalls still trips it.
 *
 * A diff whose frame fits goes as one step 2, as before. If the splitter throws (a
 * bug), the diff goes whole too, as before #152, and `onSplitFail` hears of it.
 * Throws if `stateVector` doesn't decode.
 */
export function syncStep2Frames(
  doc: Y.Doc,
  stateVector: Uint8Array,
  onSplitFail: (error: unknown) => void,
): Uint8Array[] {
  const whole = syncStep2Frame(Y.encodeStateAsUpdate(doc, stateVector));
  if (whole.byteLength <= MAX_MESSAGE_BYTES) return [whole];
  let pieces: Uint8Array[];
  try {
    pieces = splitStateAsUpdate(doc, stateVector);
  } catch (error) {
    onSplitFail(error);
    return [whole];
  }
  const last = pieces.length - 1;
  return pieces.map((piece, i) => (i === last ? syncStep2Frame(piece) : updateFrame(piece)));
}
