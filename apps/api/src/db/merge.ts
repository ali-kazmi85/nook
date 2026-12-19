import * as Y from 'yjs';

/**
 * A snapshot that doesn't parse or apply, with no usable previous generation to rebuild it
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

/** Whether a parsed update applies: `Y.applyUpdate` on a scratch doc doesn't throw (#145). */
export function applies(update: Uint8Array): boolean {
  try {
    Y.applyUpdate(new Y.Doc(), update);
    return true;
  } catch {
    return false;
  }
}

/**
 * `inputs` merged, if the merge doesn't throw, parses and applies; otherwise null. Bytes
 * can parse and still fail to merge or apply (#145), and a stored snapshot that fails to
 * apply leaves its board stuck. A lone input comes back from `mergeUpdates` unread, so it
 * is parsed here; with two or more the merge reads them all (see below).
 *
 * A state whose structs wait on content it doesn't hold (pending structs) still applies:
 * Yjs keeps them, so they integrate once the missing content arrives (#145).
 */
function usable(inputs: Uint8Array[]): Uint8Array | null {
  let update: Uint8Array;
  try {
    update = Y.mergeUpdates(inputs);
  } catch {
    return null;
  }
  if (inputs.length === 1 && !parses(update)) return null;
  return applies(update) ? update : null;
}

/** Whether a stored snapshot can be a base: it parses and applies (#143, #145). */
export function usableSnapshot(state: Uint8Array): boolean {
  return usable([state]) !== null;
}

/**
 * Merges a snapshot (`base`) and the tail, leaving out tail rows that don't parse (#23)
 * and rows that make the merge throw or the merged state fail to apply (#145): one would
 * make the board unloadable, or be folded into a snapshot that is. Returns null when
 * `base` isn't usable: a corrupt snapshot can't be left out, since the rows it covers may
 * be gone (#143).
 *
 * The fast path relies on how yjs (13.6) merges: with two or more inputs, `mergeUpdates`
 * reads every input to its end with the same struct reader and delete-set reader that
 * `decodeUpdate` uses, so it throws exactly when some input doesn't parse. With one
 * input it returns it unread, so a lone input is always checked with `parses`.
 * `repository.merge.test.ts` pins both behaviours. A clean merge costs one merge and one
 * scratch apply, with no per-row work.
 *
 * Otherwise rows that don't parse are dropped, and each remaining offender is the row
 * that ends the shortest failing prefix, found by bisection: about log2(rows) merges and
 * applies per offender. `kept`, the base and the rows accepted so far, always applies.
 */
export function mergeSkippingCorrupt(
  base: Uint8Array[],
  tail: { seq: number; update: Uint8Array }[],
): { update: Uint8Array; corrupt: number[] } | null {
  const clean = usable([...base, ...tail.map((r) => r.update)]);
  if (clean) return { update: clean, corrupt: [] };
  if (!usable(base)) return null;
  const corrupt: number[] = [];
  let rest = tail.filter((row) => {
    if (parses(row.update)) return true;
    corrupt.push(row.seq);
    return false;
  });
  const kept = [...base];
  const withRows = (count: number) =>
    usable([...kept, ...rest.slice(0, count).map((r) => r.update)]);
  for (;;) {
    const all = withRows(rest.length);
    if (all) return { update: all, corrupt: corrupt.sort((a, b) => a - b) };
    // `kept` with no rows of `rest` applies, and with all of them doesn't: find the
    // shortest failing prefix.
    let good = 0;
    let bad = rest.length;
    while (bad - good > 1) {
      const mid = (good + bad) >> 1;
      if (withRows(mid)) good = mid;
      else bad = mid;
    }
    kept.push(...rest.slice(0, good).map((r) => r.update));
    corrupt.push((rest[good] as { seq: number }).seq);
    rest = rest.slice(bad);
  }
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
