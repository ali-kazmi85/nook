import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';

/**
 * Bus-only control messages (#36). They never reach a client, so their types are
 * picked well clear of the client wire protocol's (`SyncMessage`).
 */
export const BusControl = {
  /** A gateway instance started serving the board on this channel. */
  hello: 0x70,
  /** Reply to a hello, addressed to its sender: "I serve this board too, and I've seen you". */
  welcome: 0x71,
  /**
   * "Reload the board from the store": sent instead of a catch-up too large for one
   * PUBLISH (#92). Every update a catch-up would carry was stored before it was skipped.
   */
  reload: 0x72,
} as const;

export type ControlFrame =
  | { type: 'hello' }
  | { type: 'reload' }
  /** `awareness` carries the replying instance's local presence, or null if it has none. */
  | { type: 'welcome'; to: string; awareness: Uint8Array | null };

export const HELLO_FRAME = Uint8Array.of(BusControl.hello);
export const RELOAD_FRAME = Uint8Array.of(BusControl.reload);

export function welcomeFrame(to: string, awareness: Uint8Array | null): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, BusControl.welcome);
  encoding.writeVarString(encoder, to);
  encoding.writeVarUint8Array(encoder, awareness ?? new Uint8Array());
  return encoding.toUint8Array(encoder);
}

/** Decodes a control frame, or returns null if `data` isn't one. */
export function decodeControlFrame(data: Uint8Array): ControlFrame | null {
  try {
    const decoder = decoding.createDecoder(data);
    switch (decoding.readVarUint(decoder)) {
      case BusControl.hello:
        return { type: 'hello' };
      case BusControl.reload:
        return { type: 'reload' };
      case BusControl.welcome: {
        const to = decoding.readVarString(decoder);
        const awareness = decoding.readVarUint8Array(decoder);
        return { type: 'welcome', to, awareness: awareness.byteLength > 0 ? awareness : null };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * Whether other gateway instances serve the same board (#36), so a lone instance
 * can skip Redis PUBLISH for its board.
 *
 * Every PUBLISH reports how many subscribers received it, this instance included.
 * One receiver means nobody else is listening: the instance is alone until another
 * instance shows up. A newcomer announces itself with a hello as soon as it has
 * subscribed, and every instance that hears it replies with a welcome. The newcomer
 * loads the board only after those replies, so an update a lone instance persisted
 * without publishing is usually in the store by then. That wait only saves a round
 * trip: whenever an instance stops being alone, its room catches the peers up on
 * what they missed (`onChange(false)`), which is what keeps them correct when a hello
 * was missed, came late or the receiver count was short.
 *
 * A lone instance still publishes one frame per `probeMs`, so it notices a peer
 * whose hello it missed (e.g. while that peer's Redis subscriber was reconnecting).
 */
/** Called when the instance becomes alone or stops being alone, with the PUBLISH count behind it. */
export type PeersChange = (alone: boolean, receivers: number | null) => void;

export class BoardPeers {
  private others = true;
  /** Bumped by every sign of another instance; a PUBLISH result older than that is stale. */
  private epoch = 0;
  private welcomes = 0;
  private expected = 0;
  private settle: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastSent = Number.NEGATIVE_INFINITY;
  private closed = false;
  private readonly probeMs: number;
  private readonly onChange: PeersChange;

  constructor(probeMs: number, onChange: PeersChange = () => undefined) {
    this.probeMs = probeMs;
    this.onChange = onChange;
  }

  /** True once a PUBLISH reached no other instance, until another instance shows up. */
  get alone(): boolean {
    return !this.others;
  }

  /** Whether to skip a PUBLISH: nobody else listens, and the last probe was recent. */
  skip(): boolean {
    return !this.others && performance.now() - this.lastSent < this.probeMs;
  }

  /** Another instance announced itself or published on the channel. */
  seen(): void {
    this.epoch += 1;
    this.set(true, null);
  }

  /** Runs a PUBLISH and learns from its receiver count whether anyone else listens. */
  async publish(send: () => Promise<number>): Promise<number> {
    const epoch = this.epoch;
    this.lastSent = performance.now();
    const receivers = await send();
    // A hello that arrived while this PUBLISH was in flight is newer than its count.
    if (epoch === this.epoch) this.set(receivers > 1, receivers);
    return receivers;
  }

  /**
   * Publishes this instance's hello, then waits until every other instance that
   * received it has replied, or `timeoutMs` passed (a peer may be shutting down).
   */
  async announce(send: () => Promise<number>, timeoutMs: number): Promise<void> {
    const receivers = await this.publish(send);
    this.expected = receivers - 1;
    if (this.closed || this.welcomes >= this.expected) return;
    await new Promise<void>((resolve) => {
      this.settle = resolve;
      this.timer = setTimeout(() => this.finish(), timeoutMs);
    });
  }

  /** A welcome addressed to this instance arrived. Replies may beat the hello's PUBLISH result. */
  welcomed(): void {
    this.seen();
    this.welcomes += 1;
    if (this.settle && this.welcomes >= this.expected) this.finish();
  }

  /** Stops waiting for replies, now and in any later `announce`: the room closed. */
  close(): void {
    this.closed = true;
    this.finish();
  }

  private finish(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const settle = this.settle;
    this.settle = null;
    settle?.();
  }

  private set(others: boolean, receivers: number | null): void {
    if (others === this.others) return;
    this.others = others;
    this.onChange(!others, receivers);
  }
}

/**
 * Doc updates no peer received: their PUBLISH was skipped, counted at most this
 * instance, or failed. Kept as the lowest missed clock per client rather than as the
 * updates themselves, so memory doesn't grow while an instance stays alone.
 */
export class MissedUpdates {
  private from: Map<number, number> | null = null;

  /** Whether any missed update is waiting for a catch-up. */
  get pending(): boolean {
    return this.from !== null;
  }

  /** Records an update that was stored but reached no peer. */
  note(update: Uint8Array): void {
    this.merge(Y.parseUpdateMeta(update).from);
  }

  /**
   * Everything in `doc` from the lowest missed clocks on, plus its whole delete set
   * (which covers missed deletions), then forgets them. `restore` remembers them
   * again, for when the catch-up itself reached no peer. Null if nothing was missed.
   */
  take(doc: Y.Doc): { update: Uint8Array; restore: () => void } | null {
    const from = this.from;
    if (!from) return null;
    const since = Y.decodeStateVector(Y.encodeStateVector(doc));
    for (const [client, clock] of from) {
      since.set(client, Math.min(since.get(client) ?? 0, clock));
    }
    this.from = null;
    return {
      update: Y.encodeStateAsUpdate(doc, Y.encodeStateVector(since)),
      restore: () => this.merge(from),
    };
  }

  private merge(clocks: Map<number, number>): void {
    const from = (this.from ??= new Map());
    for (const [client, clock] of clocks) {
      from.set(client, Math.min(from.get(client) ?? clock, clock));
    }
  }
}
