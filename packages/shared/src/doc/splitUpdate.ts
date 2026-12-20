import * as Y from 'yjs';
import { MAX_MESSAGE_BYTES } from './limits';
import { OBJECTS_KEY } from './read';

/** The size a piece of a split update aims for (ADR-011). */
export const UPDATE_PIECE_BYTES = 512 * 1024;
/**
 * No piece is larger, unless a single struct alone is: the 1 MB frame limit minus
 * room for the frame and bus headers, as for a catch-up (#92).
 */
export const MAX_UPDATE_PIECE_BYTES = MAX_MESSAGE_BYTES - 1024;

type Struct = Y.Item | Y.GC;
type DeleteSet = ReturnType<typeof Y.createDeleteSet>;
interface DeleteRange {
  clock: number;
  len: number;
}

/** One struct of the diff, from `offset` on, in the order the pieces send them. */
interface Entry {
  client: number;
  struct: Struct;
  /** What is written for `struct`, covering its clocks in order (`standIn`). */
  written: Struct[];
  offset: number;
  bytes: number;
  piece: number;
}

/**
 * A piece being built: its structs in order, and its deletions per client: `before`
 * of what the receiver had already, `after` of the piece's own structs, or of values
 * its structs replace. They only part when the deletions don't fit with the structs.
 */
interface Piece {
  entries: Entry[];
  before: Map<number, DeleteRange[]>;
  after: Map<number, DeleteRange[]>;
}

/** An upper bound on the encoded size of one delete range, with its client's header. */
const DELETE_RANGE_BYTES = 20;
/** Room for a piece's per-client headers. */
const HEADER_BYTES = 64;

export interface SplitOptions {
  /** The size each piece aims for. */
  pieceBytes?: number;
  /** No piece is larger, unless one struct alone is. */
  maxBytes?: number;
}

/**
 * Splits the update that would bring a doc at `stateVector` up to `doc` (a sync step
 * 2) into updates to be applied in order (ADR-011).
 */
export function splitStateAsUpdate(
  doc: Y.Doc,
  stateVector: Uint8Array,
  options: SplitOptions = {},
): Uint8Array[] {
  const from = Y.decodeStateVector(stateVector);
  const to = Y.decodeStateVector(Y.encodeStateVector(doc));
  return split(doc, from, to, Y.createDeleteSetFromStructStore(doc.store), options);
}

/**
 * Splits `update`, which `doc` has just emitted (its `update` event), into updates to
 * be applied in order (ADR-011).
 */
export function splitDocUpdate(
  doc: Y.Doc,
  update: Uint8Array,
  options: SplitOptions = {},
): Uint8Array[] {
  const { from, to } = Y.parseUpdateMeta(update);
  return split(doc, from, to, Y.decodeUpdate(update).ds, options);
}

/**
 * The structs of `doc` from `from` up to `to` per client, plus the deletions `ds`, as
 * updates that each apply on their own to a doc that has everything before `from`,
 * and each leave a board that passes `applyValidatedUpdate` if the whole would:
 *
 * - Each client's structs go in clock order (Yjs holds back a struct after a gap),
 *   and a struct only after the ones it builds on (origin, right origin, parent).
 * - No cut falls inside an object's creation: its entry in `objects` and the props
 *   that follow it. Elsewhere an edit cut in two is still a valid object.
 * - A deletion goes with the first piece holding what it deletes, never an earlier
 *   one, so text is never longer and the board never has more objects than at some
 *   point of its history, and no piece leaves a deletion waiting (#240);
 *   but a map value's deletion goes with the value that replaced it, so no object is
 *   ever left without a prop.
 *
 * A piece goes over `maxBytes` only if one struct alone does.
 */
function split(
  doc: Y.Doc,
  from: Map<number, number>,
  to: Map<number, number>,
  ds: DeleteSet,
  { pieceBytes = UPDATE_PIECE_BYTES, maxBytes: limit = MAX_UPDATE_PIECE_BYTES }: SplitOptions,
): Uint8Array[] {
  const entries = orderStructs(doc, from, to);
  const unsafe = unsafeCuts(doc, entries);
  let piece = 0;
  let bytes = 0;
  entries.forEach((entry, i) => {
    const over = bytes + entry.bytes > pieceBytes;
    const forced = bytes + entry.bytes > limit - HEADER_BYTES;
    if (bytes > 0 && over && (!unsafe[i] || forced)) {
      piece += 1;
      bytes = 0;
    }
    entry.piece = piece;
    bytes += entry.bytes;
  });
  const pieces: Piece[] = Array.from({ length: piece + 1 }, () => ({
    entries: [],
    before: new Map(),
    after: new Map(),
  }));
  for (const entry of entries) pieces[entry.piece]?.entries.push(entry);
  assignDeletes(doc, from, entries, ds, pieces);
  return pieces.flatMap((p) => encodePiece(p, limit));
}

/**
 * What to write for `struct`, as structs covering its clocks in order. An object's
 * prop value that was replaced later has lost its content to Yjs's garbage collection
 * (`ContentDeleted`), so sent as is it would leave the object without that prop until
 * the piece with the new value. Values replaced one after another by one client merge
 * into one such struct, each replaced by the next, so only its last clock matters to
 * the prop: that clock is sent holding the prop's current value (an empty type, if the
 * value is one), the clocks before it as they are, and the whole run is deleted with
 * the value that replaced it (`assignDeletes`). Every doc ends up the same: deleted
 * content isn't kept. Yjs merges such a run only within one prop of one object, and
 * the props of a deleted object become GC structs, which never touch a prop.
 */
function standIn(struct: Struct, objects: Y.Map<unknown>): Struct[] {
  if (
    !(struct instanceof Y.Item) ||
    !(struct.content instanceof Y.ContentDeleted) ||
    struct.parentSub === null ||
    !(struct.parent instanceof Y.AbstractType) ||
    struct.parent._item?.parent !== objects
  ) {
    return [struct];
  }
  const current = struct.parent._map.get(struct.parentSub);
  if (
    !current ||
    current.deleted ||
    !(current.content instanceof Y.ContentAny || current.content instanceof Y.ContentType)
  ) {
    return [struct];
  }
  const { client, clock } = struct.id;
  const last = clock + struct.length - 1;
  const replaced =
    struct.length > 1
      ? [
          new Y.Item(
            struct.id,
            null,
            struct.origin,
            null,
            struct.rightOrigin,
            struct.parent,
            struct.parentSub,
            new Y.ContentDeleted(struct.length - 1),
          ),
        ]
      : [];
  const value = new Y.Item(
    Y.createID(client, last),
    null,
    struct.length > 1 ? Y.createID(client, last - 1) : struct.origin,
    null,
    struct.rightOrigin,
    struct.parent,
    struct.parentSub,
    current.content.copy(),
  );
  return [...replaced, value];
}

/** `written`'s structs that hold clocks from `clock` on, each with its offset. */
function partsFrom(written: Struct[], clock: number): { part: Struct; offset: number }[] {
  return written
    .filter((part) => part.id.clock + part.length > clock)
    .map((part) => ({ part, offset: Math.max(0, clock - part.id.clock) }));
}

function measure(written: Struct[], clock: number): number {
  const encoder = new Y.UpdateEncoderV1();
  for (const { part, offset } of partsFrom(written, clock)) part.write(encoder, offset);
  return encoder.toUint8Array().byteLength;
}

/** The IDs `item` needs the receiver to have, written from `offset` on. */
function dependencies(item: Y.Item, offset: number): Y.ID[] {
  // From an offset, the origin is the struct's own previous clock.
  const origin = offset > 0 ? null : item.origin;
  const deps = [origin, item.rightOrigin].filter((id): id is Y.ID => id !== null);
  if (origin === null && item.rightOrigin === null && item.parent instanceof Y.AbstractType) {
    const parent = item.parent._item;
    if (parent) deps.push(parent.id);
  }
  return deps;
}

/** The structs to send, in an order in which each one's dependencies come first. */
function orderStructs(doc: Y.Doc, from: Map<number, number>, to: Map<number, number>): Entry[] {
  /** Per client, the clock up to which the receiver has everything so far. */
  const sent = new Map(from);
  const cursors = new Map<number, number>();
  for (const [client, end] of to) {
    const structs = doc.store.clients.get(client);
    const start = from.get(client) ?? 0;
    if (!structs || end <= start) continue;
    cursors.set(client, Y.findIndexSS(structs, start));
  }
  const objects = doc.getMap(OBJECTS_KEY);
  // A client outside the diff is one the receiver has as far as this doc does.
  const has = (id: Y.ID) => !to.has(id.client) || id.clock < (sent.get(id.client) ?? 0);
  const next = (client: number): { struct: Struct; offset: number } | null => {
    const structs = doc.store.clients.get(client);
    const index = cursors.get(client);
    const struct = index === undefined ? undefined : structs?.[index];
    const clock = sent.get(client) ?? 0;
    if (!struct || clock >= (to.get(client) ?? 0)) return null;
    return { struct, offset: clock - struct.id.clock };
  };
  const ready = (client: number) => {
    const head = next(client);
    if (!head) return false;
    const { struct, offset } = head;
    return !(struct instanceof Y.Item) || dependencies(struct, offset).every(has);
  };

  const entries: Entry[] = [];
  let waiting = [...cursors.keys()];
  let current: number | undefined;
  for (;;) {
    // Stay on one client while it can go on.
    if (current === undefined || !ready(current)) {
      waiting = waiting.filter((client) => next(client) !== null);
      if (waiting.length === 0) return entries;
      current = waiting.find(ready);
      // Every struct in a doc builds on structs the doc had before it, so one is ready.
      if (current === undefined) throw new Error('No struct of the diff can go next');
    }
    const head = next(current);
    if (!head) continue;
    const { struct, offset } = head;
    const written = standIn(struct, objects);
    const bytes = measure(written, struct.id.clock + offset);
    entries.push({ client: current, struct, written, offset, bytes, piece: 0 });
    sent.set(current, struct.id.clock + struct.length);
    cursors.set(current, (cursors.get(current) ?? 0) + 1);
  }
}

/** The entry in `objects` of the object `struct` belongs to, if any. */
function objectOf(struct: Struct, objects: Y.Map<unknown>): Y.Item | null {
  if (!(struct instanceof Y.Item)) return null;
  let parent = struct.parent;
  while (parent instanceof Y.AbstractType) {
    const item = parent._item;
    if (!item) return null;
    if (item.parent === objects) return item;
    parent = item.parent;
  }
  return null;
}

/**
 * For each entry, whether a cut just before it would fall inside an object's creation:
 * after the object's entry in `objects`, before the last of its own props that follow
 * it with nothing from elsewhere in between (GC structs aside).
 */
function unsafeCuts(doc: Y.Doc, entries: Entry[]): boolean[] {
  const objects = doc.getMap(OBJECTS_KEY);
  const unsafe = entries.map(() => false);
  let run: { object: Y.Item; props: Y.AbstractType<unknown>; start: number; last: number } | null =
    null;
  const close = () => {
    if (run) for (let i = run.start + 1; i <= run.last; i++) unsafe[i] = true;
    run = null;
  };
  entries.forEach(({ struct }, i) => {
    // GC structs are content of a deleted type (a replaced text's characters follow
    // it), so they don't end a creation.
    if (run && (struct instanceof Y.GC || objectOf(struct, objects) === run.object)) {
      if (struct instanceof Y.Item && struct.parent === run.props) run.last = i;
      return;
    }
    close();
    if (
      struct instanceof Y.Item &&
      struct.parent === objects &&
      struct.content instanceof Y.ContentType
    ) {
      run = { object: struct, props: struct.content.type, start: i, last: i };
    }
  });
  close();
  return unsafe;
}

/** Puts each deleted range in the piece it has to go with (see `split`). */
function assignDeletes(
  doc: Y.Doc,
  from: Map<number, number>,
  entries: Entry[],
  ds: DeleteSet,
  pieces: Piece[],
): void {
  const byClient = groupByClient(entries);
  /** The piece that brings the receiver the struct at `clock`, or -1 if it has it. */
  const pieceAt = (client: number, clock: number): number => {
    if (clock < (from.get(client) ?? 0)) return -1;
    const list = byClient.get(client) ?? [];
    let low = 0;
    let high = list.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const entry = list[mid];
      if (!entry) break;
      const start = entry.struct.id.clock + entry.offset;
      if (clock < start) high = mid - 1;
      else if (clock >= entry.struct.id.clock + entry.struct.length) low = mid + 1;
      else return entry.piece;
    }
    // Not part of this diff, so the receiver must have it already.
    return -1;
  };
  const add = (piece: number, own: boolean, client: number, clock: number, len: number) => {
    const target = pieces[piece];
    if (!target) return;
    const deletes = own ? target.after : target.before;
    const ranges = deletes.get(client) ?? [];
    const last = ranges.at(-1);
    if (last && last.clock + last.len === clock) last.len += len;
    else ranges.push({ clock, len });
    deletes.set(client, ranges);
  };

  for (const [client, ranges] of ds.clients) {
    const structs = doc.store.clients.get(client) ?? [];
    const known = from.get(client) ?? 0;
    for (const { clock, len } of ranges) {
      const end = clock + len;
      let index: number;
      try {
        index = Y.findIndexSS(structs, clock);
      } catch {
        // A deletion of something this doc doesn't have: it can only go last.
        add(pieces.length - 1, true, client, clock, len);
        continue;
      }
      for (let at = clock; at < end && index < structs.length; index++) {
        const struct = structs[index];
        if (!struct) break;
        const stop = Math.min(end, struct.id.clock + struct.length);
        const replaced =
          struct instanceof Y.Item && struct.parentSub !== null && struct.right !== null
            ? pieceAt(struct.right.id.client, struct.right.id.clock)
            : -1;
        // The receiver's state vector can fall inside a struct (deleted structs merge,
        // #240): it has the clocks before it, and the rest comes in a piece, which the
        // deletion of the rest must not run ahead of.
        const place = (start: number, until: number) => {
          const target = pieceAt(client, start);
          const piece = Math.max(0, target, replaced);
          add(piece, piece === target || piece === replaced, client, start, until - start);
        };
        if (at < known && known < stop) {
          place(at, known);
          place(known, stop);
        } else place(at, stop);
        at = stop;
      }
    }
  }
}

/**
 * Encodes a piece. If its deletions don't fit with its structs, they go in pieces of
 * their own: those of what the receiver had first, as they would have gone with the
 * structs, and those of the piece's own structs (or of values they replace) after.
 */
function encodePiece(piece: Piece, limit: number): Uint8Array[] {
  const all = new Map(piece.before);
  for (const [client, ranges] of piece.after) {
    all.set(client, [...(all.get(client) ?? []), ...ranges]);
  }
  const whole = encode(piece.entries, all);
  if (whole.byteLength <= limit || all.size === 0) return [whole];
  const structs = piece.entries.length > 0 ? [encode(piece.entries, new Map())] : [];
  return [
    ...deletionPieces(piece.before, limit),
    ...structs,
    ...deletionPieces(piece.after, limit),
  ];
}

/** Deletions alone, in pieces within `limit`. */
function deletionPieces(deletes: Map<number, DeleteRange[]>, limit: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  const perPiece = Math.max(1, Math.floor((limit - HEADER_BYTES) / DELETE_RANGE_BYTES));
  let chunk = new Map<number, DeleteRange[]>();
  let count = 0;
  for (const [client, ranges] of deletes) {
    for (const range of ranges) {
      if (count === perPiece) {
        out.push(encode([], chunk));
        chunk = new Map();
        count = 0;
      }
      const list = chunk.get(client) ?? [];
      list.push(range);
      chunk.set(client, list);
      count += 1;
    }
  }
  if (count > 0) out.push(encode([], chunk));
  return out;
}

function groupByClient(entries: Entry[]): Map<number, Entry[]> {
  const byClient = new Map<number, Entry[]>();
  for (const entry of entries) {
    const list = byClient.get(entry.client) ?? [];
    list.push(entry);
    byClient.set(entry.client, list);
  }
  return byClient;
}

/** A Yjs update (v1) holding `entries` and the deletions `deletes`. */
function encode(entries: Entry[], deletes: Map<number, DeleteRange[]>): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  const byClient = groupByClient(entries);
  // Higher client ids first, as Yjs writes them.
  encoder.writeLen(byClient.size);
  for (const [client, list] of [...byClient].sort(([a], [b]) => b - a)) {
    const [first] = list;
    if (!first) continue;
    const parts = list.flatMap(({ struct, written, offset }) =>
      partsFrom(written, struct.id.clock + offset),
    );
    encoder.writeLen(parts.length);
    encoder.writeClient(client);
    encoder.writeLen(first.struct.id.clock + first.offset);
    for (const { part, offset } of parts) part.write(encoder, offset);
  }
  encoder.writeLen(deletes.size);
  for (const [client, ranges] of [...deletes].sort(([a], [b]) => b - a)) {
    encoder.resetDsCurVal();
    encoder.writeLen(client);
    encoder.writeLen(ranges.length);
    for (const { clock, len } of [...ranges].sort((a, b) => a.clock - b.clock)) {
      encoder.writeDsClock(clock);
      encoder.writeDsLen(len);
    }
  }
  return encoder.toUint8Array();
}
