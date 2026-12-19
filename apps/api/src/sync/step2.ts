import { MAX_MESSAGE_BYTES, splitStateAsUpdate } from '@nook/shared';
import * as Y from 'yjs';
import { syncStep2Frame, updateFrame } from './protocol';

/**
 * Margin for the bytes pieces spend on their own headers, and for `boardBytes` being an
 * estimate: a split whose pieces add up to less than the limit plus this is checked
 * against the exact whole frame.
 */
const SLACK_BYTES = 64 * 1024;

export interface Step2Options {
  /**
   * About how large the board is encoded (the room's running total). The diff is never
   * larger, so a board well under one frame is encoded whole without splitting first.
   * Only decides which is tried first; the result is the same either way.
   */
  boardBytes: number;
  /** Hears of a splitter that threw (a bug); the diff then goes whole. */
  onSplitFail: (error: unknown) => void;
}

/**
 * The frames answering a sync step 1 from a client at `stateVector` (#152). A browser
 * fires `message` only once a whole frame has arrived, so a 20 MB step 2 on a slow link
 * is 30 s and more without a sign of life, and the client's heartbeat (ADR-003 point 7)
 * gave up on it. So a step 2 whose frame would pass the 1 MB message limit goes in
 * pieces cut like a client's (ADR-011): every piece but the last as a sync update, the
 * last as the step 2, after which the client counts as synced. Each piece that arrives
 * resets the client's watchdog, and a download that stalls still trips it.
 *
 * A diff whose frame fits goes as one step 2, byte for byte as before. If the splitter
 * throws, the diff goes whole too, as before #152. Throws if `stateVector` doesn't
 * decode.
 *
 * A large board's diff is split without being encoded whole first: the whole is
 * encoded only when the pieces show it may fit, which they do only when it is small.
 * So no more than the pieces and their frames are held at once, each piece letting go
 * as its frame is made.
 */
export function syncStep2Frames(
  doc: Y.Doc,
  stateVector: Uint8Array,
  { boardBytes, onSplitFail }: Step2Options,
): Uint8Array[] {
  const fitting = (): Uint8Array | null => {
    const whole = syncStep2Frame(Y.encodeStateAsUpdate(doc, stateVector));
    return whole.byteLength <= MAX_MESSAGE_BYTES ? whole : null;
  };
  if (boardBytes <= MAX_MESSAGE_BYTES - SLACK_BYTES) {
    const whole = fitting();
    if (whole) return [whole];
  }
  let frames: Uint8Array[];
  try {
    frames = splitStateAsUpdate(doc, stateVector);
  } catch (error) {
    // Validates the state vector (it throws on one that doesn't decode) before reporting.
    const whole = syncStep2Frame(Y.encodeStateAsUpdate(doc, stateVector));
    onSplitFail(error);
    return [whole];
  }
  const bytes = frames.reduce((sum, piece) => sum + piece.byteLength, 0);
  if (bytes <= MAX_MESSAGE_BYTES + SLACK_BYTES) {
    const whole = fitting();
    if (whole) return [whole];
  }
  const last = frames.length - 1;
  frames.forEach((piece, i) => {
    frames[i] = i === last ? syncStep2Frame(piece) : updateFrame(piece);
  });
  return frames;
}
