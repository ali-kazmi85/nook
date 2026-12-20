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

/** A scratch doc with `update` applied, or null if `Y.applyUpdate` throws (#145). */
function applied(update: Uint8Array): Y.Doc | null {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    return doc;
  } catch {
    return null;
  }
}

/** Whether a parsed update applies: `Y.applyUpdate` on a scratch doc doesn't throw (#145). */
export function applies(update: Uint8Array): boolean {
  return applied(update) !== null;
}

/** Whether a doc holds content waiting on content it doesn't have (pending structs). */
function hasPending(doc: Y.Doc): boolean {
  return doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
}

/**
 * `inputs` merged, if the merge doesn't throw, parses and applies; otherwise null. Bytes
 * can parse and still fail to merge or apply (#145), and a stored snapshot that fails to
 * apply leaves its board stuck. A lone input comes back from `mergeUpdates` unread, so it
 * is parsed here; with two or more the merge reads them all (see below).
 *
 * A state whose structs wait on content it doesn't hold (pending structs) still applies:
 * Yjs keeps them, so they integrate once the missing content arrives (#145). `pending`
 * says whether it holds any.
 */
function usable(inputs: Uint8Array[]): { update: Uint8Array; pending: boolean } | null {
  let update: Uint8Array;
  try {
    update = Y.mergeUpdates(inputs);
  } catch {
    return null;
  }
  if (inputs.length === 1 && !parses(update)) return null;
  const doc = applied(update);
  return doc ? { update, pending: hasPending(doc) } : null;
}

/** Whether a stored snapshot can be a base: it parses and applies (#143, #145). */
export function usableSnapshot(state: Uint8Array): boolean {
  return usable([state]) !== null;
}

/**
 * `merged` (`base` and `rows` merged, and usable) without the pending content `base`
 * holds that `rows` don't complete (#215, ADR-012): content a snapshot already held
 * pending that is still pending once the rows after it are merged. So pending content
 * stays in snapshots for one generation: the compaction that folds it in from tail rows
 * keeps it, and the next one drops it unless the content it waits on has arrived.
 *
 * The result is the content that integrates in `merged` (encoded from a doc with gc off,
 * so deleted content stays) merged with `rows` as stored, so every row's content stays,
 * pending or not. It runs only when `base` itself holds pending content, so other states
 * are returned as merged. If any step throws, `merged` is returned as it is: the policy
 * drops content only when what is left applies.
 */
function dropExpiredPending(
  base: Uint8Array[],
  rows: Uint8Array[],
  merged: { update: Uint8Array; pending: boolean },
): { update: Uint8Array; expired: boolean } {
  const unchanged = { update: merged.update, expired: false };
  if (!merged.pending || !usable(base)?.pending) return unchanged;
  try {
    const doc = new Y.Doc({ gc: false });
    Y.applyUpdate(doc, merged.update);
    doc.store.pendingStructs = null;
    doc.store.pendingDs = null;
    const update = Y.mergeUpdates([Y.encodeStateAsUpdate(doc), ...rows]);
    Y.applyUpdate(new Y.Doc(), update);
    return { update, expired: true };
  } catch {
    return unchanged;
  }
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
 * that ends the shortest failing prefix, found by bisection. The base and the rows
 * accepted so far are kept as one merged update that applies, so each step merges and
 * applies it with at most the remaining rows: per offender, one check of all of them and
 * about log2(rows) bisection steps. All of it runs synchronously, and no row is given up
 * to save time: a slow load beats a board missing valid rows (ADR-012, cost).
 *
 * The blamed row is the one whose arrival makes the state fail, so when an earlier row
 * fails only once a later valid row is present, the later one is blamed and the earlier
 * one kept. Skipped rows are never deleted, so an operator can still recover it.
 *
 * Content `base` held pending that is still pending after the merge is left out
 * (`dropExpiredPending`, #215), unless `expire` is false; `expired` says whether any was.
 */
export function mergeSkippingCorrupt(
  base: Uint8Array[],
  tail: { seq: number; update: Uint8Array }[],
  { expire = true }: { expire?: boolean } = {},
): { update: Uint8Array; corrupt: number[]; expired: boolean } | null {
  const settle = (rows: Uint8Array[], merged: { update: Uint8Array; pending: boolean }) =>
    expire ? dropExpiredPending(base, rows, merged) : { update: merged.update, expired: false };
  const updates = tail.map((r) => r.update);
  const clean = usable([...base, ...updates]);
  if (clean) return { ...settle(updates, clean), corrupt: [] };
  let kept = usable(base)?.update;
  if (!kept) return null;
  const corrupt: number[] = [];
  let rest = tail.filter((row) => {
    if (parses(row.update)) return true;
    corrupt.push(row.seq);
    return false;
  });
  for (;;) {
    const state: Uint8Array = kept;
    const withRows = (count: number) =>
      usable([state, ...rest.slice(0, count).map((r) => r.update)]);
    const all = withRows(rest.length);
    if (all) {
      corrupt.sort((a, b) => a - b);
      const rows = tail.filter((r) => !corrupt.includes(r.seq)).map((r) => r.update);
      return { ...settle(rows, all), corrupt };
    }
    // `kept` with no rows of `rest` applies, and with all of them doesn't: find the
    // shortest failing prefix, keeping the merged state of the longest one that applies.
    let good = 0;
    let bad = rest.length;
    let goodState: Uint8Array = state;
    while (bad - good > 1) {
      const mid = (good + bad) >> 1;
      const merged = withRows(mid);
      if (merged) {
        good = mid;
        goodState = merged.update;
      } else bad = mid;
    }
    kept = goodState;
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
 * Every client's deleted clock ranges in `update`, as [start, end) pairs sorted by start,
 * with overlapping and adjacent ranges joined (`mergeDeleteSets` sorts and joins them).
 */
function deletedRanges(update: Uint8Array): Map<number, [number, number][]> {
  const { clients } = Y.mergeDeleteSets([Y.decodeUpdate(update).ds]);
  const ranges = new Map<number, [number, number][]>();
  for (const [client, items] of clients) {
    ranges.set(
      client,
      items.map(({ clock, len }): [number, number] => [clock, clock + len]),
    );
  }
  return ranges;
}

/**
 * Whether every range `needs` deletes lies inside one range `has` deletes. Both are
 * sorted (`deletedRanges`), so one pass over each client's ranges suffices.
 */
function deletesWithin(
  has: Map<number, [number, number][]>,
  needs: Map<number, [number, number][]>,
): boolean {
  for (const [client, ranges] of needs) {
    const held = has.get(client) ?? [];
    let i = 0;
    for (const [start, end] of ranges) {
      while (i < held.length && (held[i] as [number, number])[1] < end) i++;
      const range = held[i];
      if (!range || range[0] > start) return false;
    }
  }
  return true;
}

/**
 * Whether `later` holds every client's clock range that `earlier` holds (both must
 * parse), by two measures: the end of each client's structs from clock 0 with no gap
 * (its state vector), and the end of its last struct (`parseUpdateMeta`), which also
 * counts rows that continue a client from before them. And whether `later` deletes every
 * range `earlier` deletes: a row can hold deletions only, which adds no struct (#211). A
 * snapshot covers what it was merged from, its previous generation and the rows between
 * them merged by `mergeSkippingCorrupt`: a merge keeps every input's structs and
 * deletions except the expired pending content it leaves out (#215). So one that doesn't
 * has lost content, even if it parses (#143).
 */
export function covers(later: Uint8Array, earlier: Uint8Array): boolean {
  return covering(later)(earlier);
}

/**
 * `covers` with `later` read once, for checking many updates against one state: a
 * compaction checks each row it would delete against the snapshot it writes (#215).
 */
export function covering(later: Uint8Array): (earlier: Uint8Array) => boolean {
  const vector = (update: Uint8Array) => Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update));
  const has = { vector: vector(later), to: Y.parseUpdateMeta(later).to, ds: deletedRanges(later) };
  return (earlier) =>
    reaches(has.vector, vector(earlier)) &&
    reaches(has.to, Y.parseUpdateMeta(earlier).to) &&
    deletesWithin(has.ds, deletedRanges(earlier));
}
