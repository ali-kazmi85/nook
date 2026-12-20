import * as Y from 'yjs';

/**
 * Why a sync step 2 from the gateway didn't sync `doc` (issue 224):
 * - `undecodable`: the update isn't one Yjs can read (truncated, empty or garbage).
 *   Nothing of it is applied.
 * - `not-applied`: it decoded, but applying it threw before it was all in.
 * - `incomplete`: it applied, but `doc` still lacks some of what the gateway's sync step 1
 *   said it holds: for example a diff cut for another doc, which Yjs parks as pending.
 */
export type Step2Failure = 'undecodable' | 'not-applied' | 'incomplete';

/** Whether `doc` holds every client's clock in the state vector `stateVector`. */
function covers(doc: Y.Doc, stateVector: Uint8Array): boolean {
  for (const [client, clock] of Y.decodeStateVector(stateVector)) {
    if (Y.getState(doc.store, client) < clock) return false;
  }
  return true;
}

/**
 * Applies a sync step 2's `update` to `doc` with `origin`, and says whether that synced
 * it (null) or why not. y-protocols' `readSyncStep2` logs and swallows a failure, so its
 * caller can't tell a step 2 that applied nothing from one that applied everything.
 *
 * The update is decoded on its own first, so one that can't be read never reaches the
 * doc: Yjs integrates the structs before it reads the delete set, so a truncated update
 * would otherwise leave half of itself behind. A throw while applying counts only if it
 * came before the update was in: an observer that throws afterwards (a bug elsewhere) is
 * logged, as y-protocols does, and the step 2 still counts.
 *
 * The provider also applies a sync update on a socket not yet synced (a step 2 piece)
 * through here, with no `serverState`, so one it can't read or apply is caught too.
 *
 * `serverState` is the state vector of the gateway's latest sync step 1 on this socket, if
 * one came. The gateway's doc only grows, so a step 2 answered after it brings at least
 * that much. Content the gateway itself holds as pending isn't in its state vector, so a
 * step 2 carrying it still counts once the rest is in.
 */
export function applyStep2(
  doc: Y.Doc,
  update: Uint8Array,
  origin: unknown,
  serverState: Uint8Array | null,
): Step2Failure | null {
  try {
    Y.decodeUpdate(update);
  } catch {
    return 'undecodable';
  }
  let applied = false;
  try {
    // One transaction around the apply: a throw inside it is the apply's own, while
    // observers run after it, once `applied` is set.
    Y.transact(
      doc,
      () => {
        Y.applyUpdate(doc, update, origin);
        applied = true;
      },
      origin,
      false,
    );
  } catch (error) {
    console.error('Caught an error while applying a sync step 2', error);
  }
  if (!applied) return 'not-applied';
  if (serverState && !covers(doc, serverState)) return 'incomplete';
  return null;
}
