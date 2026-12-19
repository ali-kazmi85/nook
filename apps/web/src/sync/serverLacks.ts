import * as Y from 'yjs';

/** How Yjs encodes an update with no structs and no deletions. */
const EMPTY_UPDATE = [0, 0];

/**
 * What of `update` a peer whose state vector is `stateVector` lacks: the structs past
 * its clocks, cut inside a struct where needed, and every deletion in `update`, since
 * a state vector doesn't say which deletions the peer has (issue 176). Null when that
 * is nothing at all.
 */
export function lackedBy(update: Uint8Array, stateVector: Uint8Array): Uint8Array | null {
  const diff = Y.diffUpdate(update, stateVector);
  const empty = diff.length === EMPTY_UPDATE.length && diff.every((b, i) => b === EMPTY_UPDATE[i]);
  return empty ? null : diff;
}
