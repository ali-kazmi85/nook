import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

/**
 * Bus-only control messages (#36). They never reach a client, so their types are
 * picked well clear of the client wire protocol's (`SyncMessage`).
 */
export const BusControl = {
  /** A gateway instance started serving the board on this channel. */
  hello: 0x70,
  /** Reply to a hello, addressed to its sender: "I serve this board too, and I've seen you". */
  welcome: 0x71,
} as const;

export type ControlFrame =
  | { type: 'hello' }
  /** `awareness` carries the replying instance's local presence, or null if it has none. */
  | { type: 'welcome'; to: string; awareness: Uint8Array | null };

export const HELLO_FRAME = Uint8Array.of(BusControl.hello);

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
 * without publishing is already in the store by then.
 *
 * A lone instance still publishes one frame per `probeMs`, so it notices a peer
 * whose hello it missed (e.g. while its Redis subscriber was reconnecting).
 */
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
  private readonly onChange: (alone: boolean) => void;

  constructor(probeMs: number, onChange: (alone: boolean) => void = () => undefined) {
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
    this.set(true);
  }

  /** Runs a PUBLISH and learns from its receiver count whether anyone else listens. */
  async publish(send: () => Promise<number>): Promise<number> {
    const epoch = this.epoch;
    this.lastSent = performance.now();
    const receivers = await send();
    // A hello that arrived while this PUBLISH was in flight is newer than its count.
    if (epoch === this.epoch) this.set(receivers > 1);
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

  private set(others: boolean): void {
    if (others === this.others) return;
    this.others = others;
    this.onChange(!others);
  }
}
