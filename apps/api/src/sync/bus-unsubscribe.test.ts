import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createRedisBusFromClients } from './bus';

/**
 * #137: a room-close UNSUBSCRIBE that fails leaves the channel abandoned, like a
 * SUBSCRIBE that timed out (#128): it is unsubscribed again on the next 'ready', unless a
 * handler holds it by then.
 */
describe('redis bus room-close UNSUBSCRIBE that fails (#137)', () => {
  function fakes() {
    const calls: string[] = [];
    /** What the next SUBSCRIBE and UNSUBSCRIBE do; `pending` waits for `settle`. */
    const next = { subscribe: 'ok' as string, unsubscribe: 'ok' as string };
    const waiting: ((error?: Error) => void)[] = [];
    const reply = (outcome: string, value: number) => {
      if (outcome === 'ok') return Promise.resolve(value);
      if (outcome === 'pending') {
        return new Promise<number>((resolve, reject) =>
          waiting.push((error) => (error ? reject(error) : resolve(value))),
        );
      }
      return Promise.reject(new Error(outcome));
    };
    const subscriber = Object.assign(new EventEmitter(), {
      status: 'ready',
      subscribe(channel: string) {
        calls.push(`subscribe ${channel}`);
        return reply(next.subscribe, 1);
      },
      unsubscribe(channel: string) {
        calls.push(`unsubscribe ${channel}`);
        return reply(next.unsubscribe, 0);
      },
      quit: async () => 'OK' as const,
    });
    const publisher = { publish: async () => 0, quit: async () => 'OK' as const };
    const bus = createRedisBusFromClients(publisher as never, subscriber as never);
    /** Emits 'ready' and returns what the bus sent on it. */
    const ready = async () => {
      calls.length = 0;
      subscriber.emit('ready');
      await new Promise((resolve) => setImmediate(resolve));
      return [...calls];
    };
    const settle = (error?: Error) => waiting.splice(0).forEach((done) => done(error));
    return { bus, calls, next, ready, settle };
  }

  /** Subscribes `board:1`, then closes it with an UNSUBSCRIBE that fails with `error`. */
  async function closedWithFailure(error: string) {
    const f = fakes();
    const unsubscribe = await f.bus.subscribe('board:1', () => undefined);
    f.next.unsubscribe = error;
    await expect(unsubscribe()).rejects.toThrow(error);
    f.next.unsubscribe = 'ok';
    return f;
  }

  const ERRORS = [
    'Reached the max retries per request limit (which is 2). Refer to "maxRetriesPerRequest" option for details.',
    'Command timed out',
    'Connection is closed.',
    'Stream connection ended and command aborted.',
  ];

  it.each(ERRORS)('unsubscribes the channel again on the next ready after: %s', async (error) => {
    const { calls, ready } = await closedWithFailure(error);
    expect(calls).toEqual(['subscribe board:1', 'unsubscribe board:1']);
    expect(await ready()).toEqual(['unsubscribe board:1']);
  });

  it('sends nothing on later readies once that UNSUBSCRIBE went through', async () => {
    const { ready } = await closedWithFailure(ERRORS[0] ?? '');
    expect(await ready()).toEqual(['unsubscribe board:1']);
    expect(await ready()).toEqual([]);
  });

  it('keeps trying on each ready while that UNSUBSCRIBE fails', async () => {
    const { next, ready } = await closedWithFailure(ERRORS[0] ?? '');
    next.unsubscribe = 'Connection is closed.';
    expect(await ready()).toEqual(['unsubscribe board:1']);
    next.unsubscribe = 'ok';
    expect(await ready()).toEqual(['unsubscribe board:1']);
    expect(await ready()).toEqual([]);
  });

  it('leaves a channel a room subscribed to again, and forgets it once that SUBSCRIBE succeeds', async () => {
    const { bus, ready } = await closedWithFailure(ERRORS[0] ?? '');
    const unsubscribe = await bus.subscribe('board:1', () => undefined);
    expect(await ready()).toEqual([]);

    // Closed again, this time cleanly: nothing is left to undo.
    await unsubscribe();
    expect(await ready()).toEqual([]);
  });

  it('does not undo a SUBSCRIBE in flight for the channel', async () => {
    const { bus, next, ready, settle } = await closedWithFailure(ERRORS[0] ?? '');
    next.subscribe = 'pending';
    const again = bus.subscribe('board:1', () => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await ready()).toEqual([]);
    settle();
    await again;
    expect(await ready()).toEqual([]);
  });

  it('keeps the channel abandoned when the SUBSCRIBE that overtook it fails', async () => {
    const { bus, next, ready, settle } = await closedWithFailure(ERRORS[0] ?? '');
    next.subscribe = 'pending';
    const again = bus.subscribe('board:1', () => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    settle(new Error('Connection is closed.'));
    await expect(again).rejects.toThrow('Connection is closed.');
    expect(await ready()).toEqual(['unsubscribe board:1']);
  });

  it('leaves alone channels whose UNSUBSCRIBE went through', async () => {
    const { bus, ready } = fakes();
    const unsubscribe = await bus.subscribe('board:1', () => undefined);
    await unsubscribe();
    expect(await ready()).toEqual([]);
  });
});
