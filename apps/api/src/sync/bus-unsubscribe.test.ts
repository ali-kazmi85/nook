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
    const publisher = {
      async publish(channel: string) {
        calls.push(`publish ${channel}`);
        return 0;
      },
      quit: async () => 'OK' as const,
    };
    const bus = createRedisBusFromClients(publisher as never, subscriber as never);
    /** Emits 'ready' and returns what the bus sent on it. */
    const ready = async () => {
      calls.length = 0;
      subscriber.emit('ready');
      await new Promise((resolve) => setImmediate(resolve));
      return [...calls];
    };
    const settle = (error?: Error) => waiting.splice(0).forEach((done) => done(error));
    return { bus, calls, next, ready, settle, subscriber };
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

  it('keeps the channel abandoned when its UNSUBSCRIBE fails while an overtaking SUBSCRIBE that then fails holds it', async () => {
    // E.g. a reconnect attempt that is accepted, then closed: the close flushes the
    // UNSUBSCRIBE while a new room waits for 'ready', then fails that wait. A SUBSCRIBE
    // a drop interrupted may still be resent on the next 'ready'.
    const { bus, next, ready, settle } = fakes();
    const unsubscribe = await bus.subscribe('board:1', () => undefined);
    next.unsubscribe = 'pending';
    next.subscribe = 'pending';
    const closing = unsubscribe();
    const again = bus.subscribe('board:1', () => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    settle(new Error('Connection is closed.'));
    await expect(closing).rejects.toThrow('Connection is closed.');
    await expect(again).rejects.toThrow('Connection is closed.');
    next.unsubscribe = 'ok';
    expect(await ready()).toEqual(['unsubscribe board:1']);
  });

  it('leaves alone channels whose UNSUBSCRIBE went through', async () => {
    const { bus, ready } = fakes();
    const unsubscribe = await bus.subscribe('board:1', () => undefined);
    await unsubscribe();
    expect(await ready()).toEqual([]);
  });
});

/** #137 AC5: a closed bus sends nothing, whatever ioredis does after its QUIT. */
describe('redis bus after close (#137)', () => {
  function fakes() {
    const calls: string[] = [];
    let unsubscribeFails = false;
    let subscribeTimesOut = false;
    const pending: (() => void)[] = [];
    const subscriber = Object.assign(new EventEmitter(), {
      status: 'ready',
      subscribe(...channels: string[]) {
        calls.push(`subscribe ${channels.join(' ')}`);
        if (!subscribeTimesOut) return Promise.resolve(channels.length);
        return new Promise<number>((_resolve, reject) =>
          pending.push(() => reject(new Error('Command timed out'))),
        );
      },
      async unsubscribe(channel: string) {
        calls.push(`unsubscribe ${channel}`);
        if (unsubscribeFails) throw new Error('Command timed out');
        return 0;
      },
      quit: async () => 'OK' as const,
    });
    const publisher = {
      async publish(channel: string) {
        calls.push(`publish ${channel}`);
        return 0;
      },
      quit: async () => 'OK' as const,
    };
    const bus = createRedisBusFromClients(publisher as never, subscriber as never);
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    return {
      bus,
      calls,
      subscriber,
      flush,
      failUnsubscribe: () => (unsubscribeFails = true),
      timeOutSubscribe: () => (subscribeTimesOut = true),
      timeOut: () => pending.splice(0).forEach((reject) => reject()),
    };
  }

  it('neither unsubscribes an abandoned channel nor resubscribes on a later ready', async () => {
    const { bus, calls, subscriber, flush, failUnsubscribe } = fakes();
    await bus.subscribe('board:held', () => undefined);
    const unsubscribe = await bus.subscribe('board:gone', () => undefined);
    failUnsubscribe();
    await expect(unsubscribe()).rejects.toThrow('Command timed out');
    subscriber.emit('close');
    await bus.close();
    calls.length = 0;
    subscriber.emit('ready');
    await flush();
    expect(calls).toEqual([]);
  });

  it('stops retrying a resubscribe that timed out', async () => {
    const { bus, calls, subscriber, flush, timeOutSubscribe, timeOut } = fakes();
    await bus.subscribe('board:1', () => undefined);
    timeOutSubscribe();
    subscriber.emit('close');
    subscriber.emit('ready');
    await flush();
    await bus.close();
    calls.length = 0;
    timeOut();
    await flush();
    expect(calls).toEqual([]);
  });

  it('does not undo a SUBSCRIBE that times out after close', async () => {
    const { bus, calls, flush, timeOutSubscribe, timeOut } = fakes();
    timeOutSubscribe();
    const subscribed = bus.subscribe('board:1', () => undefined);
    await flush();
    await bus.close();
    calls.length = 0;
    timeOut();
    await expect(subscribed).rejects.toThrow('Command timed out');
    await flush();
    expect(calls).toEqual([]);
  });

  it('sends no SUBSCRIBE for a room waiting on the connection when the bus closes', async () => {
    const { bus, calls, subscriber, flush } = fakes();
    subscriber.status = 'connecting';
    const subscribed = bus.subscribe('board:1', () => undefined);
    await bus.close();
    subscriber.status = 'ready';
    subscriber.emit('ready');
    await expect(subscribed).rejects.toThrow('closed');
    await flush();
    expect(calls).toEqual([]);
  });

  it('refuses SUBSCRIBE and PUBLISH once closed', async () => {
    const { bus, calls } = fakes();
    await bus.close();
    await expect(bus.subscribe('board:1', () => undefined)).rejects.toThrow(
      'redis subscriber is closed',
    );
    await expect(bus.publish('board:1', { origin: 'a', data: new Uint8Array() })).rejects.toThrow(
      'bus is closed',
    );
    expect(calls).toEqual([]);
  });
});
