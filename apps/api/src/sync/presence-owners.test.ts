import { MAX_PRESENCE_STATE_BYTES } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import {
  MAX_BUS_PRESENCE_CLOCK,
  MAX_PRESENCE_CLOCK,
  PresenceOwners,
  type PresenceSource,
} from './presence-owners';
import type { AwarenessEntry } from './protocol';

type Socket = { name: string };
type Source = PresenceSource<Socket>;

const HOLD_MS = 30_000;
const state = (name: string) => JSON.stringify({ name });
const entry = (clientId: number, clock: number, json: string): AwarenessEntry => ({
  clientId,
  clock,
  json,
});

/**
 * A room's use of `PresenceOwners`, with y-protocols' rule for applying an entry: a
 * receiver keeps it only if its clock is newer than what it has for the id, or equal
 * for a removal of a state it still has.
 */
class Harness {
  now = 0;
  readonly owners = new PresenceOwners<Socket>(HOLD_MS, () => this.now);
  readonly meta = new Map<number, { clock: number; present: boolean; by: Source }>();
  readonly rejected: string[] = [];
  /** Entries a receiver ignored because their clock was not newer. */
  readonly ignored: AwarenessEntry[] = [];
  private handingOver = false;
  readonly violations: string[] = [];

  admit(source: Source, entries: AwarenessEntry[], floor?: number): AwarenessEntry[] {
    const { accepted, rejected, handovers } = this.owners.admit(
      source,
      entries,
      (id) => this.meta.get(id)?.clock,
      floor,
    );
    this.rejected.push(...rejected);
    for (const e of accepted) this.apply(source, e);
    for (const { id, floor: departure } of handovers) {
      // As the room does: a refused claim leaves the owner's removal to be applied.
      if (!this.handOver(id, departure)) this.apply(source, entry(id, departure, 'null'));
    }
    return accepted;
  }

  leave(socket: Socket): void {
    for (const id of this.owners.ownedBy(socket)) {
      if (this.handOver(id, (this.meta.get(id)?.clock ?? 0) + 1)) continue;
      this.remove(id);
    }
  }

  timeout(id: number): void {
    const meta = this.meta.get(id);
    if (!meta?.present) return;
    this.remove(id);
    this.handOver(id, this.meta.get(id)?.clock ?? 0);
  }

  handOver(id: number, floor: number): boolean {
    const claim = this.owners.release(id);
    if (!claim) return false;
    this.handingOver = true;
    const taken = this.admit(claim.source, [claim.entry], floor).length > 0;
    this.handingOver = false;
    if (taken && !this.meta.get(id)?.present)
      this.violations.push(`handover of ${id} left no state`);
    return taken;
  }

  private remove(id: number): void {
    const meta = this.meta.get(id);
    if (meta?.present) this.meta.set(id, { ...meta, clock: meta.clock + 1, present: false });
  }

  private apply(source: Source, e: AwarenessEntry): void {
    const current = this.meta.get(e.clientId);
    const clock = current?.clock ?? 0;
    const removal = e.json === 'null';
    // Only the source whose state is shown may change it, except through a handover.
    if (current?.present && current.by !== source && !this.handingOver) {
      this.violations.push(
        `${nameOf(source)} changed ${e.clientId} owned by ${nameOf(current.by)}`,
      );
    }
    if (clock < e.clock || (clock === e.clock && removal && current?.present)) {
      this.meta.set(e.clientId, { clock: e.clock, present: !removal, by: source });
    } else {
      this.ignored.push(e);
    }
  }
}

const nameOf = (source: Source) => (typeof source === 'string' ? source : source.name);

describe('PresenceOwners (#98)', () => {
  const a = { name: 'a' };
  const b = { name: 'b' };

  it('gives an id to the first source that announces it and holds everyone else', () => {
    const h = new Harness();
    expect(h.admit(a, [entry(1, 1, state('Ada'))])).toHaveLength(1);

    expect(h.admit(b, [entry(1, 9, state('Mallory'))])).toEqual([]);
    expect(h.admit('peer', [entry(1, 9, state('Mallory'))])).toEqual([]);
    expect(h.admit('peer', [entry(1, 10, 'null')])).toEqual([]);

    expect(h.rejected).toEqual(['client-id-owned', 'client-id-owned', 'client-id-owned']);
    expect(h.meta.get(1)).toMatchObject({ present: true, by: a });
    expect(h.owners.ownedLocally(1)).toBe(true);
    expect(h.owners.localIds()).toEqual([1]);
  });

  it('records ids announced by another instance as owned remotely', () => {
    const h = new Harness();
    h.admit('peer', [entry(5, 1, state('Bo'))]);

    expect(h.owners.ownedRemotely(5)).toBe(true);
    expect(h.owners.ownedLocally(5)).toBe(false);
    expect(h.owners.localIds()).toEqual([]);
    expect(h.admit(a, [entry(5, 2, state('Mallory'))])).toEqual([]);
  });

  it('hands a held claim over when the owner leaves, newer than the departure would be', () => {
    const h = new Harness();
    h.admit(a, [entry(1, 4, state('Ada'))]);
    // The same client, reconnected on another socket before the old one closed.
    h.admit(b, [entry(1, 4, state('Ada again'))]);

    h.leave(a);

    expect(h.meta.get(1)).toEqual({ clock: 6, present: true, by: b });
    expect(h.owners.ownedBy(b)).toEqual([1]);
    expect(h.violations).toEqual([]);
  });

  it("hands over at the owner's own removal instead of applying it", () => {
    const h = new Harness();
    h.admit('peer', [entry(1, 4, state('Ada'))]);
    h.admit(a, [entry(1, 4, state('Ada, here now'))]);

    expect(h.admit('peer', [entry(1, 5, 'null')])).toEqual([]);

    expect(h.meta.get(1)).toEqual({ clock: 6, present: true, by: a });
    expect(h.owners.ownedLocally(1)).toBe(true);
  });

  it('raises a reconnected client above its own departure, and keeps that shift', () => {
    const h = new Harness();
    h.admit(a, [entry(1, 4, state('Ada'))]);
    h.leave(a);
    expect(h.meta.get(1)).toMatchObject({ clock: 5, present: false });

    // The client resends its last clock on the new socket.
    expect(h.admit(b, [entry(1, 4, state('Ada'))])).toEqual([entry(1, 6, state('Ada'))]);
    expect(h.admit(b, [entry(1, 5, state('Ada moved'))])).toEqual([
      entry(1, 7, state('Ada moved')),
    ]);
    expect(h.admit(b, [entry(1, 6, 'null')])).toEqual([entry(1, 8, 'null')]);
    expect(h.meta.get(1)).toMatchObject({ clock: 8, present: false });
    expect(h.ignored).toEqual([]);
  });

  it('does not shift a first claim on an id nobody has seen', () => {
    const h = new Harness();
    expect(h.admit(a, [entry(1, 3, state('Ada'))])).toEqual([entry(1, 3, state('Ada'))]);
  });

  describe('drops a held claim', () => {
    const cases: [string, (h: Harness) => void][] = [
      [
        'of a socket that left',
        (h) => {
          h.admit(b, [entry(1, 2, state('Mal'))]);
          h.leave(b);
        },
      ],
      [
        'its sender withdrew',
        (h) => {
          h.admit('peer', [entry(1, 2, state('Mal'))]);
          h.admit('peer', [entry(1, 3, 'null')]);
        },
      ],
      [
        'older than the awareness timeout',
        (h) => {
          h.admit('late', [entry(1, 2, state('Mal'))]);
          h.now += HOLD_MS + 1;
        },
      ],
    ];
    for (const [label, hold] of cases) {
      it(label, () => {
        const h = new Harness();
        h.admit(a, [entry(1, 1, state('Ada'))]);
        hold(h);

        h.leave(a);

        expect(h.meta.get(1)).toMatchObject({ present: false, by: a });
        expect(h.owners.localIds()).toEqual([]);
        expect(h.owners.ownedRemotely(1)).toBe(false);
      });
    }

    it('but keeps one renewed within the timeout', () => {
      const h = new Harness();
      h.admit(a, [entry(1, 1, state('Ada'))]);
      h.admit('peer', [entry(1, 2, state('Ada'))]);
      h.now += HOLD_MS - 1;
      h.admit('peer', [entry(1, 3, state('Ada'))]);
      h.now += HOLD_MS - 1;

      h.leave(a);

      expect(h.meta.get(1)).toMatchObject({ present: true, by: 'peer' });
    });
  });

  it('keeps the latest held claim per id', () => {
    const h = new Harness();
    h.admit(a, [entry(1, 1, state('Ada'))]);
    h.admit('x', [entry(1, 2, state('X'))]);
    h.admit('y', [entry(1, 3, state('Y'))]);

    h.leave(a);

    expect(h.meta.get(1)).toMatchObject({ present: true, by: 'y' });
  });

  it('ends ownership when the state times out, handing over a held claim', () => {
    const h = new Harness();
    h.admit('gone', [entry(1, 7, state('Ada'))]);
    h.admit(a, [entry(1, 2, state('Ada'))]);

    h.timeout(1);

    expect(h.meta.get(1)).toEqual({ clock: 9, present: true, by: a });
    expect(h.owners.ownedLocally(1)).toBe(true);
  });

  it('relays a removal of an id nobody owns as sent', () => {
    const h = new Harness();
    expect(h.admit('peer', [entry(9, 3, 'null')])).toEqual([entry(9, 3, 'null')]);
    expect(h.owners.ownedRemotely(9)).toBe(false);
  });

  describe('validates every state, whoever sent it', () => {
    const cases: [string, string][] = [
      ['not JSON', '{name:'],
      ['a number', '42'],
      ['a string', '"Ada"'],
      ['an array', '[1]'],
      ['a cursor of the wrong type', JSON.stringify({ cursor: { x: 'left', y: 0 } })],
      ['a color outside the palette', JSON.stringify({ color: 'url(https://x)' })],
      ['a whitespace-only name', JSON.stringify({ name: '   ' })],
      ['a name with a bidi override', JSON.stringify({ name: 'A‮da' })],
      ['a name over 32 characters', JSON.stringify({ name: 'n'.repeat(33) })],
      ['a participant id with spaces', JSON.stringify({ participantId: 'a b' })],
      ['a selection id over 64 characters', JSON.stringify({ selection: ['i'.repeat(65)] })],
      [
        'a drawing with an odd point count',
        JSON.stringify({ drawing: { points: [1, 2, 3], color: 'ink', width: 2 } }),
      ],
      ['a state over the size cap', JSON.stringify({ pad: 'x'.repeat(MAX_PRESENCE_STATE_BYTES) })],
    ];
    for (const source of [a, 'peer'] as const) {
      for (const [label, json] of cases) {
        it(`drops ${label} from ${nameOf(source)}, keeping the rest`, () => {
          const h = new Harness();
          const accepted = h.admit(source, [entry(1, 1, json), entry(2, 1, state('Bo'))]);
          expect(accepted.map((e) => e.clientId)).toEqual([2]);
          expect(h.rejected).toEqual(['invalid-state']);
          expect(h.meta.has(1)).toBe(false);
        });
      }
    }

    it('caps socket clocks at MAX_PRESENCE_CLOCK and bus clocks at MAX_BUS_PRESENCE_CLOCK', () => {
      const caps = [
        [a, MAX_PRESENCE_CLOCK],
        ['peer', MAX_BUS_PRESENCE_CLOCK],
      ] as const;
      for (const [source, cap] of caps) {
        const h = new Harness();
        const accepted = h.admit(source, [
          entry(1, cap + 1, state('Far')),
          entry(2, Number.MAX_SAFE_INTEGER, 'null'),
          entry(3, cap, state('Edge')),
          entry(4, cap - 1, state('Below')),
        ]);
        expect(accepted.map((e) => e.clientId)).toEqual([3, 4]);
        expect(h.rejected).toEqual(['invalid-state', 'invalid-state']);
      }
    });

    it('accepts from the bus a shifted clock past the socket cap', () => {
      const h = new Harness();
      expect(h.admit('peer', [entry(1, MAX_PRESENCE_CLOCK + 2, state('Next'))])).toHaveLength(1);
    });

    it('never makes a socket clock that, or whose departure, another instance would refuse', () => {
      const h = new Harness();
      h.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 2, state('Old'))]);
      h.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 1, 'null')]);
      // Shifted past the last departure, this would land on the bus cap, its departure past it.
      expect(h.admit(a, [entry(1, 1, state('Next'))])).toEqual([]);
      expect(h.rejected).toEqual(['invalid-state']);
      expect(h.owners.ownedLocally(1)).toBe(false);

      const fits = new Harness();
      fits.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 3, state('Old'))]);
      fits.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 2, 'null')]);
      const [next] = fits.admit(a, [entry(1, 1, state('Next'))]);
      expect(next?.clock).toBe(MAX_BUS_PRESENCE_CLOCK - 1);
    });

    it('lets an owner at the last state below the bus cap remove it at the cap, but not renew it', () => {
      const h = new Harness();
      h.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 3, state('Old'))]);
      h.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 2, 'null')]);
      expect(h.admit(a, [entry(1, 1, state('A1'))])).toEqual([
        entry(1, MAX_BUS_PRESENCE_CLOCK - 1, state('A1')),
      ]);

      expect(h.admit(a, [entry(1, 2, state('A2'))])).toEqual([]);
      expect(h.rejected).toEqual(['invalid-state']);
      expect(h.admit(a, [entry(1, 2, 'null')])).toEqual([entry(1, MAX_BUS_PRESENCE_CLOCK, 'null')]);
      expect(h.meta.get(1)).toMatchObject({ present: false, clock: MAX_BUS_PRESENCE_CLOCK });
    });

    it("sends an owner's removal past the bus cap just above the state it removes", () => {
      const h = new Harness();
      h.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 4, state('Old'))]);
      h.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 3, 'null')]);
      h.admit(a, [entry(1, 1, state('A1'))]);

      expect(h.admit(a, [entry(1, 99, 'null')])).toEqual([
        entry(1, MAX_BUS_PRESENCE_CLOCK - 1, 'null'),
      ]);
      expect(h.meta.get(1)).toMatchObject({ present: false });
    });

    for (const [label, release] of [
      ['leaves', (h: Harness) => h.leave(a)],
      ['removes its state', (h: Harness) => void h.admit(a, [entry(1, 2, 'null')])],
    ] as const) {
      it(`applies the departure when the owner ${label} and the held claim would pass the cap`, () => {
        const h = new Harness();
        h.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 4, state('Old'))]);
        h.admit('peer', [entry(1, MAX_BUS_PRESENCE_CLOCK - 3, 'null')]);
        h.admit(a, [entry(1, 1, state('Owner'))]);
        h.admit(b, [entry(1, 1, state('Claim'))]);

        release(h);

        expect(h.meta.get(1)).toMatchObject({ present: false, clock: MAX_BUS_PRESENCE_CLOCK - 1 });
        expect(h.owners.ownedLocally(1)).toBe(false);
        h.leave(b);
        expect(h.meta.get(1)).toMatchObject({ present: false });
        expect(h.violations).toEqual([]);
      });
    }

    it('still shows the next owner of an id whose last owner left at the clock cap', () => {
      const h = new Harness();
      h.admit(a, [entry(1, MAX_PRESENCE_CLOCK, state('Edge'))]);
      h.leave(a);
      const [next] = h.admit(b, [entry(1, 1, state('Next'))]);
      expect(next?.clock).toBe(MAX_PRESENCE_CLOCK + 2);
      expect(h.meta.get(1)).toMatchObject({ present: true, by: b });
    });

    it('accepts non-ASCII names, unknown fields and a state exactly at the cap', () => {
      const h = new Harness();
      const atCap = JSON.stringify({ pad: '' });
      const fill = 'x'.repeat(MAX_PRESENCE_STATE_BYTES - atCap.length);
      const accepted = h.admit(a, [
        entry(1, 1, state('Zoë 🌱')),
        entry(2, 1, state('हिन्दी')),
        entry(3, 1, JSON.stringify({ future: { nested: true } })),
        entry(4, 1, JSON.stringify({ pad: fill })),
      ]);
      expect(accepted).toHaveLength(4);
    });
  });

  /**
   * Random interleavings of claims, renewals and removals from two sockets and two
   * instances on three ids, with leaves, timeouts and time passing, as one room sees
   * them. Each source sends the clocks a y-protocols client would: never decreasing.
   */
  it('never lets a non-owner change a shown state, and never drops an owner update (300 seeds)', () => {
    const sockets = [{ name: 's1' }, { name: 's2' }];
    const sources: Source[] = [...sockets, 'i1', 'i2'];
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = mulberry32(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
      const h = new Harness();
      const clocks = new Map<string, number>();
      for (let step = 0; step < 80; step += 1) {
        const roll = random();
        const id = pick([1, 2, 3]);
        if (roll < 0.08) h.leave(pick(sockets));
        else if (roll < 0.12) h.timeout(id);
        else if (roll < 0.15) h.now += pick([1_000, 15_000, HOLD_MS + 1]);
        else {
          const source = pick(sources);
          const key = `${nameOf(source)}:${id}`;
          const advance = pick([0, 1, 1, 2]);
          const clock = (clocks.get(key) ?? 0) + advance;
          clocks.set(key, clock);
          const json = roll < 0.3 ? 'null' : state(`n${clock}`);
          const ignoredBefore = h.ignored.length;
          const [accepted] = h.admit(source, [entry(id, clock, json)]);
          // A state its source may announce, with its clock moved on, always reaches receivers.
          const dropped = h.ignored.slice(ignoredBefore).some((e) => e === accepted);
          if (accepted && json !== 'null' && advance > 0 && dropped) {
            throw new Error(`seed ${seed} step ${step}: ${key} update ignored`);
          }
        }
        if (h.violations.length > 0) throw new Error(`seed ${seed}: ${h.violations.join('; ')}`);
      }
      for (const socket of sockets) h.leave(socket);
      for (const [id, meta] of h.meta) {
        if (meta.present && typeof meta.by !== 'string') {
          throw new Error(`seed ${seed}: ${id} still shown for a socket that left`);
        }
      }
    }
  });
});

/** A small seeded PRNG, so a failing seed can be replayed. */
function mulberry32(seed: number): () => number {
  let t = seed;
  return () => {
    t = (t + 0x6d2b79f5) | 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4_294_967_296;
  };
}
