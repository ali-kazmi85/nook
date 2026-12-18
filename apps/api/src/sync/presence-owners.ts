import { parsePresenceState } from '@nook/shared';
import type { AwarenessEntry } from './protocol';

/**
 * Who announced a presence state: a socket on this instance (an object), or another
 * gateway instance, by the id it publishes under on the bus (a string).
 */
export type PresenceSource<S extends object> = S | string;

export type PresenceRejection = 'client-id-owned' | 'invalid-state';

/** A claim on an owned client id, waiting for the owner to let go of it. */
export interface HeldClaim<S extends object> {
  source: PresenceSource<S>;
  entry: AwarenessEntry;
}

export interface Admission {
  /** Entries to apply and relay now, with their clocks raised where needed. */
  accepted: AwarenessEntry[];
  rejected: PresenceRejection[];
  /**
   * Ids whose owner removed its state while a claim waits for them: instead of the
   * removal, the claim takes over, with a clock above `floor` (the removal's).
   */
  handovers: { id: number; floor: number }[];
}

/**
 * The largest presence clock accepted from a socket. A client's clock grows by one per
 * change, so this is years of cursor moves at 15 Hz; a larger one could only be meant
 * to push the id's clocks past where numbers stay exact, hiding whoever announces it
 * next.
 */
export const MAX_PRESENCE_CLOCK = 2 ** 31;

/**
 * The largest presence clock accepted from another instance. Bus clocks carry the
 * sender's shift, so they may pass `MAX_PRESENCE_CLOCK`: every handover raises an id's
 * clock by at most a socket's clock plus two, so this leaves room for over 2 million
 * handovers at the socket cap, and stays below 2^53, where numbers stop being exact.
 * An instance never publishes a clock above it (see `admit`).
 */
export const MAX_BUS_PRESENCE_CLOCK = 2 ** 52;

const isLocal = <S extends object>(source: PresenceSource<S>): source is S =>
  typeof source !== 'string';

/**
 * Which socket or instance owns each awareness client id on one board (#98), so no
 * one else can change or remove that participant's presence while its owner holds it,
 * here or on any instance that knows the owner.
 *
 * Client ids are not secrets: everyone on the board sees them, and a reconnecting
 * client reuses its own. So ownership protects an owned id from forged changes and
 * removals, not from being taken over when its owner lets go: anyone can keep a claim
 * on someone else's id renewed and take it at the owner's next release, as anyone
 * could before (board names are not credentials).
 *
 * The first source to announce an id owns it until it removes the state, its socket
 * leaves, or the state times out. A claim by anyone else is held, not applied: the
 * latest per id, for at most `holdMs`. When the owner lets go, the held claim takes
 * over without a departure in between, which is how a client that reconnects before
 * its old socket is gone (on this instance or another) keeps its presence.
 *
 * Every entry of an owner is applied with its clock raised by a fixed shift, chosen
 * when it takes the id so its first state is newer than anything receivers have for
 * it, a departure included. Otherwise a reconnecting client, which resends its last
 * clock, would be ignored until its clock passed the departure's.
 */
export class PresenceOwners<S extends object> {
  private readonly owners = new Map<number, { source: PresenceSource<S>; shift: number }>();
  private readonly held = new Map<number, HeldClaim<S> & { at: number }>();
  private readonly holdMs: number;
  private readonly now: () => number;

  constructor(holdMs: number, now: () => number = () => performance.now()) {
    this.holdMs = holdMs;
    this.now = now;
  }

  /**
   * Sorts entries `source` announced into those to apply now and those held or
   * dropped. `clockOf` is the clock receivers have for an id (undefined if none), and
   * `floor`, if given, a clock a new owner's first state must also pass.
   */
  admit(
    source: PresenceSource<S>,
    entries: readonly AwarenessEntry[],
    clockOf: (id: number) => number | undefined,
    floor?: number,
  ): Admission {
    const admission: Admission = { accepted: [], rejected: [], handovers: [] };
    for (const entry of entries) {
      const { clientId: id } = entry;
      const state = parsePresenceState(entry.json);
      const local = isLocal(source);
      const cap = local ? MAX_PRESENCE_CLOCK : MAX_BUS_PRESENCE_CLOCK;
      if (state === undefined || entry.clock > cap) {
        admission.rejected.push('invalid-state');
        continue;
      }
      const owner = this.owners.get(id);
      if (owner && owner.source !== source) {
        admission.rejected.push('client-id-owned');
        if (state !== null) this.held.set(id, { source, entry, at: this.now() });
        // A removal from a claimant withdraws its claim, and touches nothing else.
        else if (this.held.get(id)?.source === source) this.held.delete(id);
        continue;
      }
      // A removal of an id nobody owns has no state to remove: it is relayed as sent.
      const fresh = state === null ? 0 : newShift(clockOf(id), floor, entry.clock);
      const shift = owner?.shift ?? fresh;
      let clock = entry.clock + shift;
      // What a socket's entry becomes here goes out on the bus, so it must pass the
      // other instances' cap. An owner can always remove its state: a removal past the
      // cap goes out just above the state it removes, which is below the cap (#98).
      if (local && state === null && clock > MAX_BUS_PRESENCE_CLOCK) {
        clock = (clockOf(id) ?? 0) + 1;
      }
      // A state must also leave room for its departure, one clock above it.
      if (local && state !== null && clock + 1 > MAX_BUS_PRESENCE_CLOCK) {
        admission.rejected.push('invalid-state');
        continue;
      }
      if (state !== null) {
        if (!owner) this.owners.set(id, { source, shift });
        admission.accepted.push({ ...entry, clock });
      } else if (owner && this.heldClaim(id)) {
        admission.handovers.push({ id, floor: clock });
      } else {
        this.owners.delete(id);
        admission.accepted.push({ ...entry, clock });
      }
    }
    return admission;
  }

  /**
   * Ends `id`'s ownership, whoever held it, and returns the claim that should take
   * over (removed from the held claims), or null if there is none recent enough.
   */
  release(id: number): HeldClaim<S> | null {
    this.owners.delete(id);
    const claim = this.heldClaim(id);
    this.held.delete(id);
    return claim && { source: claim.source, entry: claim.entry };
  }

  /** The ids a socket that left owned, ownership still in place, and drops its held claims. */
  ownedBy(source: S): number[] {
    for (const [id, claim] of this.held) if (claim.source === source) this.held.delete(id);
    return [...this.owners].filter(([, owner]) => owner.source === source).map(([id]) => id);
  }

  /** Whether one of this instance's sockets owns `id`. */
  ownedLocally(id: number): boolean {
    const owner = this.owners.get(id);
    return owner !== undefined && isLocal(owner.source);
  }

  /** Whether another instance owns `id`, so this one must not publish it. */
  ownedRemotely(id: number): boolean {
    const owner = this.owners.get(id);
    return owner !== undefined && !isLocal(owner.source);
  }

  /** Every id this instance's sockets own. */
  localIds(): number[] {
    return [...this.owners].filter(([, owner]) => isLocal(owner.source)).map(([id]) => id);
  }

  /** The claim held for `id`, unless it is older than `holdMs` (then it is dropped). */
  private heldClaim(id: number): (HeldClaim<S> & { at: number }) | null {
    const claim = this.held.get(id);
    if (!claim) return null;
    if (this.now() - claim.at <= this.holdMs) return claim;
    this.held.delete(id);
    return null;
  }
}

/** How far to raise a new owner's clocks so its first state passes `known` and `floor`. */
function newShift(known: number | undefined, floor: number | undefined, clock: number): number {
  if (known === undefined && floor === undefined) return 0;
  return Math.max(0, Math.max(known ?? 0, floor ?? 0) + 1 - clock);
}
