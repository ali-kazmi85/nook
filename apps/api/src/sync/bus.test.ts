import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { localRedisUrl } from '../test/redis';
import {
  BUS_READY_TIMEOUT_MS,
  BusUnavailableError,
  busRedisErrorLog,
  createBusFromEnv,
  createBusRedis,
  createMemoryBus,
  createRedisBus,
  createRedisBusFromClients,
  decodeBusMessage,
  encodeBusMessage,
  type Bus,
  type BusConnection,
  type BusMessage,
} from './bus';

const redisUrl = localRedisUrl();

/**
 * `createRedisBus` without its production timeouts: a 250 ms command timeout, and half a
 * second for the subscriber to connect. On a machine shared with other test runs these
 * tests would race them (#205), and what they check is delivery. The timeouts have
 * tests of their own (here, redis-freeze and bus-redis-error).
 */
function patientRedisBus(url: string, onError?: (error: unknown) => void): Bus {
  const patient = 30_000;
  const connection = (name: BusConnection) => {
    const redis = createBusRedis(url, busRedisErrorLog(name));
    redis.options.commandTimeout = patient;
    redis.options.socketTimeout = patient;
    return redis;
  };
  return createRedisBusFromClients(
    connection('publisher'),
    connection('subscriber'),
    onError,
    patient,
  );
}

/** Subscribes, and once subscribed returns a promise for the next message. */
async function nextMessage(bus: Bus, channel: string): Promise<{ next: Promise<BusMessage> }> {
  let resolve: (message: BusMessage) => void = () => undefined;
  const message = new Promise<BusMessage>((r) => (resolve = r));
  await bus.subscribe(channel, (m) => resolve(m));
  return { next: message };
}

function busContract(name: string, makeBuses: () => [Bus, Bus]) {
  describe(name, () => {
    let buses: Bus[] = [];

    afterEach(async () => {
      await Promise.all(buses.map((bus) => bus.close()));
      buses = [];
    });

    function make() {
      buses = makeBuses();
      return buses as [Bus, Bus];
    }

    it('delivers a published message to subscribers of the channel', async () => {
      const [a, b] = make();
      const channel = `test:${randomUUID()}`;
      const received: BusMessage[] = [];
      await b.subscribe(channel, (message) => received.push(message));
      const other: BusMessage[] = [];
      await b.subscribe(`${channel}-other`, (message) => other.push(message));

      const arrived = await nextMessage(b, channel);
      await a.publish(channel, { origin: 'a', data: new Uint8Array([1, 2, 3]) });
      const message = await arrived.next;

      expect(message.origin).toBe('a');
      expect([...message.data]).toEqual([1, 2, 3]);
      expect(received).toHaveLength(1);
      expect(other).toHaveLength(0);
    });

    it('reports how many subscriptions received a message, its own included', async () => {
      const [a, b] = make();
      const channel = `test:${randomUUID()}`;
      const message = { origin: 'a', data: new Uint8Array([1]) };

      expect(await a.publish(channel, message)).toBe(0);
      await b.subscribe(channel, () => undefined);
      expect(await a.publish(channel, message)).toBe(1);
      await a.subscribe(channel, () => undefined);
      expect(await a.publish(channel, message)).toBe(2);
    });

    it('stops delivering after unsubscribe', async () => {
      const [a, b] = make();
      const channel = `test:${randomUUID()}`;
      const received: BusMessage[] = [];
      const unsubscribe = await b.subscribe(channel, (message) => received.push(message));
      await unsubscribe();

      const probe = await nextMessage(b, channel);
      await a.publish(channel, { origin: 'a', data: new Uint8Array([9]) });
      await probe.next;

      expect(received).toHaveLength(0);
    });
  });
}

busContract('memory bus', () => {
  const bus = createMemoryBus();
  return [bus, bus];
});

describe.skipIf(!redisUrl)('redis bus (local REDIS_URL)', () => {
  busContract('across two connections, like two instances', () => [
    patientRedisBus(redisUrl ?? ''),
    patientRedisBus(redisUrl ?? ''),
  ]);
});

describe.skipIf(!redisUrl)('redis bus with a malformed frame (local REDIS_URL)', () => {
  it('reports and skips the frame instead of throwing, then keeps delivering', async () => {
    const errors: unknown[] = [];
    const bus = patientRedisBus(redisUrl ?? '', (error) => errors.push(error));
    const raw = new Redis(redisUrl ?? '');
    try {
      const channel = `test:${randomUUID()}`;
      const received: BusMessage[] = [];
      await bus.subscribe(channel, (message) => received.push(message));
      const good = await nextMessage(bus, channel);

      await raw.publish(channel, Buffer.from([200, 1]));
      await bus.publish(channel, { origin: 'a', data: new Uint8Array([7]) });
      await good.next;

      expect(errors).toHaveLength(1);
      expect(received.map((m) => m.origin)).toEqual(['a']);
    } finally {
      raw.disconnect();
      await bus.close();
    }
  });
});

describe('redis bus when SUBSCRIBE fails', () => {
  it('rejects every waiting subscriber, then subscribes again on the next attempt', async () => {
    const subscribeCalls: string[] = [];
    let fail = true;
    const subscriber = Object.assign(new EventEmitter(), {
      status: 'ready',
      async subscribe(channel: string) {
        subscribeCalls.push(channel);
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (fail) throw new Error('Connection is closed.');
        return 1;
      },
      async unsubscribe() {
        return 0;
      },
      async quit() {
        return 'OK' as const;
      },
    });
    const publisher = { publish: async () => 0, quit: async () => 'OK' as const };
    const bus = createRedisBusFromClients(publisher as never, subscriber as never);
    const received: BusMessage[] = [];

    const first = bus.subscribe('board:1', () => undefined);
    const second = bus.subscribe('board:1', () => undefined);
    await expect(first).rejects.toThrow('Connection is closed.');
    await expect(second).rejects.toThrow('Connection is closed.');

    fail = false;
    await bus.subscribe('board:1', (m) => received.push(m));
    subscriber.emit(
      'messageBuffer',
      Buffer.from('board:1'),
      encodeBusMessage({ origin: 'x', data: new Uint8Array([1]) }),
    );

    expect(subscribeCalls).toEqual(['board:1', 'board:1']);
    expect(received).toHaveLength(1);
  });
});

describe('redis bus SUBSCRIBE that times out (#128)', () => {
  function fakes(error: Error) {
    const calls: string[] = [];
    const subscriber = Object.assign(new EventEmitter(), {
      status: 'ready',
      async subscribe(channel: string): Promise<number> {
        calls.push(`subscribe ${channel}`);
        throw error;
      },
      async unsubscribe(channel: string) {
        calls.push(`unsubscribe ${channel}`);
        return 0;
      },
      quit: async () => 'OK' as const,
    });
    const publisher = { publish: async () => 0, quit: async () => 'OK' as const };
    return {
      bus: createRedisBusFromClients(publisher as never, subscriber as never),
      calls,
      subscriber,
    };
  }

  it('unsubscribes the channel behind a SUBSCRIBE that timed out, which may still reach Redis', async () => {
    const { bus, calls } = fakes(new Error('Command timed out'));
    await expect(bus.subscribe('board:1', () => undefined)).rejects.toThrow('Command timed out');
    expect(calls).toEqual(['subscribe board:1', 'unsubscribe board:1']);
  });

  it('unsubscribes it again on the next ready until an UNSUBSCRIBE goes through', async () => {
    const { bus, calls, subscriber } = fakes(new Error('Command timed out'));
    let unsubscribeFails = true;
    subscriber.unsubscribe = async (channel: string) => {
      calls.push(`unsubscribe ${channel}`);
      if (unsubscribeFails) throw new Error('MaxRetriesPerRequestError');
      return 0;
    };
    await expect(bus.subscribe('board:1', () => undefined)).rejects.toThrow('Command timed out');
    await expect(bus.subscribe('board:2', () => undefined)).rejects.toThrow('Command timed out');
    await new Promise((resolve) => setImmediate(resolve));

    // board:2 gets a handler meanwhile, so only board:1 is still abandoned.
    subscriber.subscribe = async (channel: string) => {
      calls.push(`subscribe ${channel}`);
      return 1;
    };
    await bus.subscribe('board:2', () => undefined);
    unsubscribeFails = false;
    calls.length = 0;
    subscriber.emit('ready');
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toEqual(['unsubscribe board:1']);

    calls.length = 0;
    subscriber.emit('ready');
    expect(calls).toEqual([]);
  });

  it('sends nothing more after a SUBSCRIBE that failed otherwise', async () => {
    const { bus, calls } = fakes(new Error('Connection is closed.'));
    await expect(bus.subscribe('board:1', () => undefined)).rejects.toThrow(
      'Connection is closed.',
    );
    expect(calls).toEqual(['subscribe board:1']);
  });
});

describe('redis bus SUBSCRIBE while the subscriber is not ready (#106)', () => {
  function fakes(status: string) {
    const subscribeCalls: string[] = [];
    const subscriber = Object.assign(new EventEmitter(), {
      status,
      async subscribe(channel: string) {
        subscribeCalls.push(channel);
        return 1;
      },
      unsubscribe: async () => 0,
      quit: async () => 'OK' as const,
    });
    const publisher = { publish: async () => 0, quit: async () => 'OK' as const };
    const bus = createRedisBusFromClients(
      publisher as never,
      subscriber as never,
      () => undefined,
      200,
    );
    return { bus, subscriber, subscribeCalls };
  }

  it('fails at once, without queueing a SUBSCRIBE, while the subscriber waits to reconnect', async () => {
    for (const status of ['reconnecting', 'close', 'end']) {
      const { bus, subscribeCalls } = fakes(status);
      const started = performance.now();
      await expect(bus.subscribe('board:1', () => undefined)).rejects.toThrow(BusUnavailableError);
      expect(performance.now() - started).toBeLessThan(50);
      expect(subscribeCalls).toEqual([]);
    }
  });

  it('waits for a connection attempt in progress, and subscribes once it is ready', async () => {
    const { bus, subscriber, subscribeCalls } = fakes('connecting');
    const subscribing = bus.subscribe('board:1', () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(subscribeCalls).toEqual([]);

    subscriber.status = 'ready';
    subscriber.emit('ready');

    await expect(subscribing).resolves.toBeTypeOf('function');
    expect(subscribeCalls).toEqual(['board:1']);
    expect(subscriber.listenerCount('close')).toBe(1);
  });

  it('shares one wait for the attempt in progress between concurrent SUBSCRIBEs', async () => {
    const { bus, subscriber, subscribeCalls } = fakes('connecting');
    const channels = Array.from({ length: 20 }, (_, i) => `board:${i}`);
    const subscribing = channels.map((channel) => bus.subscribe(channel, () => undefined));
    // The bus's own resubscribe handler, plus the one shared wait.
    expect(subscriber.listenerCount('ready')).toBe(2);
    expect(subscriber.listenerCount('end')).toBe(1);

    subscriber.status = 'ready';
    subscriber.emit('ready');

    await Promise.all(subscribing);
    expect(subscribeCalls).toEqual(channels);
    expect(subscriber.listenerCount('end')).toBe(0);
  });

  it('fails as soon as the connection attempt in progress fails', async () => {
    const { bus, subscriber } = fakes('connecting');
    const subscribing = bus.subscribe('board:1', () => undefined);
    const started = performance.now();

    subscriber.status = 'reconnecting';
    subscriber.emit('close');

    await expect(subscribing).rejects.toThrow('redis subscriber is reconnecting');
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('gives up on a connection attempt that hangs after the ready timeout', async () => {
    const { bus, subscriber, subscribeCalls } = fakes('connecting');
    const started = performance.now();

    await expect(bus.subscribe('board:1', () => undefined)).rejects.toThrow(BusUnavailableError);

    expect(performance.now() - started).toBeGreaterThanOrEqual(190);
    expect(subscribeCalls).toEqual([]);
    // Its listeners are gone; the bus's own 'close' and 'ready' handlers remain.
    expect(subscriber.listenerCount('ready')).toBe(1);
    expect(subscriber.listenerCount('end')).toBe(0);
  });

  it('fails within the ready timeout on a cold instance whose Redis is unreachable', async () => {
    const bus = createRedisBus('redis://127.0.0.1:1');
    try {
      const started = performance.now();
      await expect(bus.subscribe('board:1', () => undefined)).rejects.toThrow(BusUnavailableError);
      expect(performance.now() - started).toBeLessThan(BUS_READY_TIMEOUT_MS + 100);
    } finally {
      await bus.close();
    }
  });
});

describe('redis bus while its subscriber reconnects', () => {
  function fakes() {
    let resubscribed: () => void = () => undefined;
    const subscribed: string[][] = [];
    const subscriber = Object.assign(new EventEmitter(), {
      status: 'ready',
      subscribe: (...channels: string[]) => {
        subscribed.push(channels);
        // The first SUBSCRIBE resolves at once; a resubscribe waits for the test.
        if (subscribed.length === 1) return Promise.resolve(1);
        return new Promise((resolve) => (resubscribed = () => resolve(channels.length)));
      },
      unsubscribe: async () => 0,
      quit: async () => 'OK' as const,
    });
    const publisher = { publish: async () => 1, quit: async () => 'OK' as const };
    const bus = createRedisBusFromClients(publisher as never, subscriber as never);
    return { bus, subscriber, subscribed, resubscribe: () => resubscribed() };
  }
  const message = { origin: 'a', data: new Uint8Array([1]) };

  it('counts its own subscription, which Redis misses until it resubscribes', async () => {
    const { bus, subscriber, subscribed, resubscribe } = fakes();
    await bus.subscribe('board:1', () => undefined);
    expect(await bus.publish('board:1', message)).toBe(1);

    subscriber.emit('close');
    subscriber.status = 'reconnecting';
    expect(await bus.publish('board:1', message)).toBe(2);
    expect(await bus.publish('board:2', message)).toBe(1);

    // ioredis is 'ready' before its SUBSCRIBE went out again.
    subscriber.status = 'ready';
    subscriber.emit('ready');
    expect(subscribed.at(-1)).toEqual(['board:1']);
    expect(await bus.publish('board:1', message)).toBe(2);

    resubscribe();
    await Promise.resolve();
    expect(await bus.publish('board:1', message)).toBe(1);
  });

  it('keeps counting itself if the connection drops again before resubscribing', async () => {
    const { bus, subscriber, resubscribe } = fakes();
    await bus.subscribe('board:1', () => undefined);
    subscriber.emit('close');
    subscriber.emit('ready');
    subscriber.emit('close');

    resubscribe();
    await Promise.resolve();

    expect(await bus.publish('board:1', message)).toBe(2);
  });
});

describe('redis bus telling subscribers it subscribed again (#90)', () => {
  function fakes() {
    const pending: { channels: string[]; resolve: () => void; reject: (e: Error) => void }[] = [];
    let first = true;
    const subscriber = Object.assign(new EventEmitter(), {
      status: 'ready',
      subscribe: (...channels: string[]) => {
        // First SUBSCRIBEs resolve at once; once the connection drops, they wait for the test.
        if (first) return Promise.resolve(channels.length);
        return new Promise((resolve, reject) =>
          pending.push({ channels, resolve: () => resolve(channels.length), reject }),
        );
      },
      unsubscribe: async () => 0,
      quit: async () => 'OK' as const,
    });
    const publisher = { publish: async () => 1, quit: async () => 'OK' as const };
    const bus = createRedisBusFromClients(publisher as never, subscriber as never);
    /** Settles the oldest SUBSCRIBE still waiting: `true` resolves, `false` or an error rejects. */
    const settle = async (ok: boolean | Error = true) => {
      const next = pending.shift();
      if (ok === true) next?.resolve();
      else next?.reject(ok === false ? new Error('Connection is closed.') : ok);
      await new Promise((resolve) => setImmediate(resolve));
    };
    const reconnect = () => {
      first = false;
      subscriber.emit('close');
      subscriber.emit('ready');
    };
    return { bus, pending, settle, reconnect };
  }

  it('runs onResubscribed once the channels are subscribed again, not on the first SUBSCRIBE', async () => {
    const { bus, settle, reconnect, pending } = fakes();
    const calls: string[] = [];
    await bus.subscribe(
      'board:1',
      () => undefined,
      () => calls.push('1'),
    );
    await bus.subscribe(
      'board:2',
      () => undefined,
      () => calls.push('2'),
    );
    await bus.subscribe('board:2', () => undefined);
    expect(calls).toEqual([]);

    reconnect();
    expect(pending[0]?.channels).toEqual(['board:1', 'board:2']);
    expect(calls).toEqual([]);
    await settle();

    expect(calls).toEqual(['1', '2']);
  });

  it('waits for the live connection when it drops again before resubscribing', async () => {
    const { bus, settle, reconnect } = fakes();
    const calls: number[] = [];
    await bus.subscribe(
      'board:1',
      () => undefined,
      () => calls.push(1),
    );

    reconnect();
    reconnect();
    await settle();
    expect(calls).toEqual([]);
    await settle();

    expect(calls).toEqual([1]);
  });

  it('tells nobody when the resubscribe fails, and does on the next one that succeeds', async () => {
    const { bus, settle, reconnect } = fakes();
    const calls: number[] = [];
    await bus.subscribe(
      'board:1',
      () => undefined,
      () => calls.push(1),
    );

    reconnect();
    await settle(false);
    expect(calls).toEqual([]);
    reconnect();
    await settle();

    expect(calls).toEqual([1]);
  });

  it('tries the resubscribe again when it times out on a connection still up (#128)', async () => {
    const { bus, settle, reconnect, pending } = fakes();
    const calls: number[] = [];
    await bus.subscribe(
      'board:1',
      () => undefined,
      () => calls.push(1),
    );
    const message = { origin: 'a', data: new Uint8Array([1]) };

    reconnect();
    await settle(new Error('Command timed out'));
    expect(pending.map((p) => p.channels)).toEqual([['board:1']]);
    expect(calls).toEqual([]);
    expect(await bus.publish('board:1', message)).toBe(2);

    await settle();
    expect(calls).toEqual([1]);
    expect(await bus.publish('board:1', message)).toBe(1);
  });

  it('leaves a resubscribe that timed out on a dropped connection to the next reconnect (#128)', async () => {
    const { bus, settle, reconnect, pending } = fakes();
    await bus.subscribe('board:1', () => undefined);

    reconnect();
    reconnect();
    await settle(new Error('Command timed out'));
    expect(pending.map((p) => p.channels)).toEqual([['board:1']]);
  });

  it('never tells an unsubscribed handler or a closed bus', async () => {
    const { bus, settle, reconnect } = fakes();
    const calls: string[] = [];
    const unsubscribe = await bus.subscribe(
      'board:1',
      () => undefined,
      () => calls.push('gone'),
    );
    await bus.subscribe(
      'board:2',
      () => undefined,
      () => calls.push('closed'),
    );

    reconnect();
    await unsubscribe();
    await bus.close();
    await settle();

    expect(calls).toEqual([]);
  });
});

describe('redis bus resubscribing while a first SUBSCRIBE is under way (#116)', () => {
  function fakes() {
    const subscribed: string[][] = [];
    const waiting: (() => void)[] = [];
    const subscriber = Object.assign(new EventEmitter(), {
      status: 'ready',
      subscribe: (...channels: string[]) => {
        subscribed.push(channels);
        if (channels.includes('board:slow')) {
          return new Promise((resolve) => waiting.push(() => resolve(channels.length)));
        }
        return Promise.resolve(channels.length);
      },
      unsubscribe: async () => 0,
      quit: async () => 'OK' as const,
    });
    const publisher = { publish: async () => 1, quit: async () => 'OK' as const };
    const bus = createRedisBusFromClients(publisher as never, subscriber as never);
    const release = () => waiting.splice(0).forEach((resolve) => resolve());
    return { bus, subscriber, subscribed, release };
  }
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('leaves a channel waiting for the connection to its own SUBSCRIBE', async () => {
    const { bus, subscriber, subscribed } = fakes();
    const calls: string[] = [];
    await bus.subscribe(
      'board:1',
      () => undefined,
      () => calls.push('1'),
    );
    subscriber.emit('close');
    subscriber.status = 'connecting';
    const fresh = bus.subscribe(
      'board:2',
      () => undefined,
      () => calls.push('2'),
    );
    subscriber.status = 'ready';
    subscriber.emit('ready');
    await fresh;
    await flush();

    expect(subscribed).toEqual([['board:1'], ['board:1'], ['board:2']]);
    expect(calls).toEqual(['1']);
  });

  it('leaves a channel whose SUBSCRIBE is in flight to that SUBSCRIBE', async () => {
    const { bus, subscriber, subscribed, release } = fakes();
    const calls: string[] = [];
    await bus.subscribe(
      'board:1',
      () => undefined,
      () => calls.push('1'),
    );
    const slow = bus.subscribe(
      'board:slow',
      () => undefined,
      () => calls.push('slow'),
    );
    await flush();
    subscriber.emit('close');
    subscriber.emit('ready');
    await flush();
    release();
    await slow;
    await flush();

    expect(subscribed).toEqual([['board:1'], ['board:slow'], ['board:1']]);
    expect(calls).toEqual(['1']);
  });
});

describe('bus wire format', () => {
  it('round-trips origin and binary payload', () => {
    const frame = encodeBusMessage({ origin: 'inst-1', data: new Uint8Array([0, 255, 7]) });
    const { origin, data } = decodeBusMessage(frame);

    expect(origin).toBe('inst-1');
    expect([...data]).toEqual([0, 255, 7]);
  });

  it('rejects malformed frames', () => {
    expect(() => decodeBusMessage(Buffer.from([5, 1]))).toThrow('malformed bus frame');
    expect(() => decodeBusMessage(Buffer.alloc(0))).toThrow('malformed bus frame');
  });
});

describe('createBusFromEnv', () => {
  it('falls back to the in-process bus when REDIS_URL is unset or empty', async () => {
    for (const env of [{}, { REDIS_URL: '' }]) {
      const bus = createBusFromEnv(env);
      const arrived = await nextMessage(bus, 'c');
      await bus.publish('c', { origin: 'x', data: new Uint8Array([1]) });
      expect((await arrived.next).origin).toBe('x');
      await bus.close();
    }
  });
});
