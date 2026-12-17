import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryBus, type Bus } from './bus';
import { BUS_SUBSCRIBE_RETRY, BusLink, busRetryDelayMs, type BusLinkOptions } from './bus-link';

describe('busRetryDelayMs (#106)', () => {
  it('doubles from the initial wait up to the cap', () => {
    const delays = [1, 2, 3, 4, 5, 6, 20].map((n) => busRetryDelayMs(n, BUS_SUBSCRIBE_RETRY));
    expect(delays).toEqual([500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);
  });

  it('follows a custom schedule', () => {
    const retry = { initialMs: 100, maxMs: 1_000 };
    expect([1, 2, 3, 4, 5].map((n) => busRetryDelayMs(n, retry))).toEqual([
      100, 200, 400, 800, 1_000,
    ]);
  });
});

/** A memory bus whose SUBSCRIBE fails while `down` is set, counting every attempt. */
function flakyBus() {
  const bus = createMemoryBus();
  const state = { down: true, attempts: [] as number[], unsubscribed: 0 };
  const flaky: Bus = {
    ...bus,
    async subscribe(channel, handler, onResubscribed) {
      state.attempts.push(Date.now());
      if (state.down) throw new Error('redis subscriber is reconnecting');
      const unsubscribe = await bus.subscribe(channel, handler, onResubscribed);
      return async () => {
        state.unsubscribed += 1;
        await unsubscribe();
      };
    },
  };
  return { bus: flaky, state };
}

describe('BusLink (#106)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function link(bus: Bus, overrides: Partial<BusLinkOptions> = {}) {
    const events: Record<string, unknown>[] = [];
    const calls = { restored: 0, messages: 0 };
    const l = new BusLink({
      bus,
      channel: 'board:1',
      onMessage: () => (calls.messages += 1),
      onResubscribed: () => undefined,
      onRestored: () => (calls.restored += 1),
      retry: { initialMs: 100, maxMs: 400 },
      log: (event) => events.push(event),
      ...overrides,
    });
    return { link: l, events, calls };
  }

  it('resolves true when the first subscribe works, and logs no fallback', async () => {
    const { link: l, events, calls } = link(createMemoryBus());
    await expect(l.start()).resolves.toBe(true);
    expect(events).toEqual([]);
    expect(calls.restored).toBe(0);
    await l.close();
  });

  it('falls back at once, retries on the backoff schedule, and restores once it subscribes', async () => {
    vi.useFakeTimers({ now: 0 });
    const { bus, state } = flakyBus();
    const { link: l, events, calls } = link(bus);

    await expect(l.start()).resolves.toBe(false);
    expect(events.map((e) => e.event)).toEqual(['bus_subscribe_fail', 'bus_fallback_local']);
    expect(events[1]).toMatchObject({ retry_ms: 100 });

    await vi.advanceTimersByTimeAsync(100 + 200 + 400 + 400);
    expect(state.attempts).toEqual([0, 100, 300, 700, 1_100]);
    const fails = events.filter((e) => e.event === 'bus_subscribe_fail');
    expect(fails.map((e) => e.retry_ms)).toEqual([100, 200, 400, 400, 400]);
    expect(events.filter((e) => e.event === 'bus_fallback_local')).toHaveLength(1);
    expect(calls.restored).toBe(0);

    state.down = false;
    await vi.advanceTimersByTimeAsync(400);
    expect(calls.restored).toBe(1);
    expect(events.at(-1)).toEqual({ event: 'bus_resubscribed', after_fallback: true, attempts: 5 });

    // Subscribed: no more retries.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.attempts).toHaveLength(6);
    await bus.publish('board:1', { origin: 'x', data: new Uint8Array([1]) });
    expect(calls.messages).toBe(1);

    await l.close();
    expect(state.unsubscribed).toBe(1);
  });

  it('stops retrying when closed', async () => {
    vi.useFakeTimers({ now: 0 });
    const { bus, state } = flakyBus();
    const { link: l, calls } = link(bus);
    await l.start();

    await l.close();
    state.down = false;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(state.attempts).toHaveLength(1);
    expect(calls.restored).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unsubscribes a retry that succeeds after close, without restoring', async () => {
    vi.useFakeTimers({ now: 0 });
    const { bus, state } = flakyBus();
    let release: () => void = () => undefined;
    const held: Bus = {
      ...bus,
      async subscribe(channel, handler, onResubscribed) {
        if (state.attempts.length > 0) await new Promise<void>((r) => (release = r));
        return bus.subscribe(channel, handler, onResubscribed);
      },
    };
    const { link: l, calls } = link(held);
    await l.start();
    state.down = false;
    await vi.advanceTimersByTimeAsync(100);

    const closing = l.close();
    release();
    await closing;

    expect(calls.restored).toBe(0);
    expect(state.unsubscribed).toBe(1);
  });

  it('passes on resubscribes the bus reports only while open', async () => {
    let resubscribed: () => void = () => undefined;
    const bus: Bus = {
      ...createMemoryBus(),
      async subscribe(_channel, _handler, onResubscribed) {
        resubscribed = () => onResubscribed?.();
        return async () => undefined;
      },
    };
    let count = 0;
    const { link: l } = link(bus, { onResubscribed: () => (count += 1) });
    await l.start();

    resubscribed();
    await l.close();
    resubscribed();

    expect(count).toBe(1);
  });
});
