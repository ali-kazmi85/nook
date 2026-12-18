import * as Y from 'yjs';

/**
 * A snapshot that doesn't parse, with no usable previous generation to rebuild it
 * from (#143). The load fails closed: what the snapshot covered may exist nowhere else.
 */
export class CorruptSnapshotError extends Error {
  override name = 'CorruptSnapshotError';

  constructor(readonly uptoSeq: number) {
    super(`snapshot up to seq ${uptoSeq} is corrupt and has no usable previous generation`);
  }
}

/** Whether bytes parse as a Yjs update: the test for a corrupt row or snapshot (#23, #143). */
export function parses(update: Uint8Array): boolean {
  try {
    Y.decodeUpdate(update);
    return true;
  } catch {
    return false;
  }
}

/**
 * Merges a snapshot (`base`) and the tail, leaving out tail rows that don't parse: one
 * would make the merge throw (or, alone, become the board's state) and the board
 * unloadable. Returns null when a `base` input doesn't parse: a corrupt snapshot can't
 * be left out, since the rows it covers may be gone (#143).
 *
 * The fast path relies on how yjs (13.6) merges: with two or more inputs, `mergeUpdates`
 * reads every input to its end with the same struct reader and delete-set reader that
 * `decodeUpdate` uses, so it throws exactly when some input doesn't parse. With one
 * input it returns it unread, so a lone input is always checked with `parses`.
 * `repository.merge.test.ts` pins both behaviours. Clean loads parse each input once.
 */
export function mergeSkippingCorrupt(
  base: Uint8Array[],
  tail: { seq: number; update: Uint8Array }[],
): { update: Uint8Array; corrupt: number[] } | null {
  const inputs = [...base, ...tail.map((r) => r.update)];
  if (inputs.length >= 2) {
    try {
      return { update: Y.mergeUpdates(inputs), corrupt: [] };
    } catch {
      // Some input doesn't parse: find it below.
    }
  }
  if (!base.every(parses)) return null;
  const parts = [...base];
  const corrupt: number[] = [];
  for (const row of tail) {
    if (parses(row.update)) parts.push(row.update);
    else corrupt.push(row.seq);
  }
  return { update: Y.mergeUpdates(parts), corrupt };
}

/** Whether `has` reaches at least as far as `needs` for every client in `needs`. */
function reaches(has: Map<number, number>, needs: Map<number, number>): boolean {
  for (const [client, clock] of needs) if ((has.get(client) ?? 0) < clock) return false;
  return true;
}

/**
 * Whether `later` holds every client's clock range that `earlier` holds (both must
 * parse), by two measures: the end of each client's structs from clock 0 with no gap
 * (its state vector), and the end of its last struct (`parseUpdateMeta`), which also
 * counts rows that continue a client from before them. A snapshot always covers what it
 * was merged from (its previous generation and the rows between them), so one that
 * doesn't has lost content, even if it parses (#143).
 */
export function covers(later: Uint8Array, earlier: Uint8Array): boolean {
  const vector = (update: Uint8Array) => Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update));
  return (
    reaches(vector(later), vector(earlier)) &&
    reaches(Y.parseUpdateMeta(later).to, Y.parseUpdateMeta(earlier).to)
  );
}
