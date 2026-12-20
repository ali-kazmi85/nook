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
 * Whether the diff fits is decided on the diff itself, encoded whole: the pieces are no
 * guide, since the splitter rewrites replaced prop values and can make them much larger
 * than the diff. A diff whose frame fits goes as one step 2, byte for byte as before. A
 * larger one is let go before it is split, and each piece is replaced by its frame as
 * that is made, so an answer holds about one copy of the diff at a time. If the
 * splitter throws (a bug), the diff goes whole, as before #152, and `onSplitFail`
 * hears of it. Throws if `stateVector` doesn't decode.
 */
export function syncStep2Frames(
  doc: Y.Doc,
  stateVector: Uint8Array,
  onSplitFail: (error: unknown) => void,
): Uint8Array[] {
  return diffFrames(doc, stateVector, onSplitFail, syncStep2Frame);
}

/**
 * What a socket that fell behind missed (#175): the diff from `stateVector`, cut like a
 * step 2 (`syncStep2Frames`) but every piece, the last included, a sync update, since
 * the client is synced already.
 */
export function catchUpFrames(
  doc: Y.Doc,
  stateVector: Uint8Array,
  onSplitFail: (error: unknown) => void,
): Uint8Array[] {
  return diffFrames(doc, stateVector, onSplitFail, updateFrame);
}

/**
 * What a reload brought that the live doc lacked (#235): `missed`, the part of the
 * reloaded doc's diff from `stateVector` that was new to the old doc. A frame of it
 * that fits goes as one sync update, byte for byte as before. A larger one would leave
 * every client's heartbeat watchdog waiting for a frame of many MB, and could pass the
 * 1 MB message limit, so it goes like a catch-up (`catchUpFrames`): the reloaded doc's
 * diff from `stateVector`, cut with the ADR-011 splitter. That diff holds the reloaded
 * doc's whole delete set besides `missed`, which receivers that have them ignore.
 */
export function reloadFrames(
  fresh: Y.Doc,
  stateVector: Uint8Array,
  missed: Uint8Array,
  onSplitFail: (error: unknown) => void,
): Uint8Array[] {
  // In a function of its own, so a frame too large is garbage once it returns.
  const fitting = () => {
    const frame = updateFrame(missed);
    return frame.byteLength <= MAX_MESSAGE_BYTES ? frame : null;
  };
  const fits = fitting();
  return fits ? [fits] : catchUpFrames(fresh, stateVector, onSplitFail);
}

function diffFrames(
  doc: Y.Doc,
  stateVector: Uint8Array,
  onSplitFail: (error: unknown) => void,
  lastFrame: (update: Uint8Array) => Uint8Array,
): Uint8Array[] {
  const whole = () => lastFrame(Y.encodeStateAsUpdate(doc, stateVector));
  // In a function of its own, so a frame too large is garbage once it returns.
  const fitting = () => {
    const frame = whole();
    return frame.byteLength <= MAX_MESSAGE_BYTES ? frame : null;
  };
  const fits = fitting();
  if (fits) return [fits];
  let frames: Uint8Array[];
  try {
    frames = splitStateAsUpdate(doc, stateVector);
  } catch (error) {
    onSplitFail(error);
    return [whole()];
  }
  const last = frames.length - 1;
  frames.forEach((piece, i) => {
    frames[i] = i === last ? lastFrame(piece) : updateFrame(piece);
  });
  return frames;
}
