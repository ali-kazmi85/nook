import * as Y from 'yjs';

/** Clock ranges per client, as [start, end) pairs sorted by start, overlaps joined. */
export type Ranges = Map<number, [number, number][]>;

/** The struct ids (Skip structs left out) and the deletions an update holds. */
export interface Content {
  structs: Ranges;
  deletes: Ranges;
}

function joined(ranges: Ranges): Ranges {
  const out: Ranges = new Map();
  for (const [client, list] of ranges) {
    const sorted = [...list].sort((x, y) => x[0] - y[0]);
    const merged: [number, number][] = [];
    for (const [start, end] of sorted) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else if (end > start) merged.push([start, end]);
    }
    if (merged.length > 0) out.set(client, merged);
  }
  return out;
}

function add(ranges: Ranges, client: number, start: number, end: number): void {
  const list = ranges.get(client) ?? [];
  list.push([start, end]);
  ranges.set(client, list);
}

/**
 * Exactly which struct ids and deletions `update` holds (#215). Unlike `covers`, which
 * measures how far each client reaches, this is a containment test: content after a gap
 * counts only for the clocks it really holds.
 */
export function contentOf(update: Uint8Array): Content {
  const { structs, ds } = Y.decodeUpdate(update);
  const ids: Ranges = new Map();
  for (const struct of structs) {
    if (struct instanceof Y.Skip) continue;
    add(ids, struct.id.client, struct.id.clock, struct.id.clock + struct.length);
  }
  const deletes: Ranges = new Map();
  for (const [client, items] of ds.clients) {
    for (const { clock, len } of items) add(deletes, client, clock, clock + len);
  }
  return { structs: joined(ids), deletes: joined(deletes) };
}

/** Everything in any of `contents`. */
export function union(contents: Content[]): Content {
  const all = (key: keyof Content) => {
    const ranges: Ranges = new Map();
    for (const content of contents) {
      for (const [client, list] of content[key]) {
        for (const [start, end] of list) add(ranges, client, start, end);
      }
    }
    return joined(ranges);
  };
  return { structs: all('structs'), deletes: all('deletes') };
}

function rangesMinus(a: Ranges, b: Ranges): Ranges {
  const out: Ranges = new Map();
  for (const [client, list] of a) {
    const held = b.get(client) ?? [];
    for (const [start, end] of list) {
      let from = start;
      for (const [s, e] of held) {
        if (e <= from || s >= end) continue;
        if (s > from) add(out, client, from, s);
        from = Math.max(from, e);
        if (from >= end) break;
      }
      if (from < end) add(out, client, from, end);
    }
  }
  return joined(out);
}

/** What `a` holds that `b` doesn't. */
export function minus(a: Content, b: Content): Content {
  return { structs: rangesMinus(a.structs, b.structs), deletes: rangesMinus(a.deletes, b.deletes) };
}

/** Whether `content` holds nothing. */
export function isEmpty(content: Content): boolean {
  return content.structs.size === 0 && content.deletes.size === 0;
}

/** The clients `content` holds structs or deletions of. */
export function clientsOf(content: Content): Set<number> {
  return new Set([...content.structs.keys(), ...content.deletes.keys()]);
}
