import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_COMMAND_TIMEOUT_MS } from '../redis';
import { localRedisUrl } from '../test/redis';
import { redisProxy, type TcpProxy } from '../test/tcp-proxy';
import {
  createBusRedis,
  createRedisBusFromClients,
  type Bus,
  type BusMessage,
  type Unsubscribe,
} from './bus';

const redisUrl = localRedisUrl();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The subscriber's socket and command timeouts, longer than any test. The tests make every
 * drop themselves, and time out only the command meant to: on a busy machine the
 * production timers would fail steps meant to succeed, and a SUBSCRIBE that timed out
 * would be sent again (#205).
 */
const NO_TIMEOUT_MS = 30_000;

/** A bus subscriber through `proxy`, with no timeouts of its own (see NO_TIMEOUT_MS). */
function patientSubscriber(proxy: TcpProxy): Redis {
  const subscriber = createBusRedis(proxy.url, () => undefined);
  subscriber.options.socketTimeout = NO_TIMEOUT_MS;
  subscriber.options.commandTimeout = NO_TIMEOUT_MS;
  return subscriber;
}

/** How many SUBSCRIBEs naming `channel` the proxy passed on to Redis. */
function subscribesTo(proxy: TcpProxy, channel: string): number {
  return proxy
    .commands()
    .filter(([name, ...args]) => name?.toLowerCase() === 'subscribe' && args.includes(channel))
    .length;
}

/**
 * #116: after a reconnect, the bus alone subscribes its channels again, once each, and
 * tells their handlers when that SUBSCRIBE went through. The bus's subscriber goes through
 * a proxy the test drops and restores, which counts every SUBSCRIBE it passes on to Redis
 * (not MONITOR, which falls seconds behind on a busy Redis, #205).
 */
/**
 * Each test takes about a second alone, and a reconnect that long or longer when other
 * test runs share the machine (#205). The waits below are for events: a longer bound
 * only matters when one never comes.
 */
const RECONNECT_TEST_TIMEOUT_MS = 30_000;

describe.skipIf(!redisUrl)(
  'redis bus SUBSCRIBEs after a reconnect (#116)',
  { timeout: RECONNECT_TEST_TIMEOUT_MS },
  () => {
    let proxy: TcpProxy;
    let direct: Redis;
    let subscriber: Redis;
    let bus: Bus;
    let stderr: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
      stderr = vi.spyOn(console, 'error');
      proxy = await redisProxy(redisUrl ?? '');
      direct = new Redis(redisUrl ?? '');
      subscriber = patientSubscriber(proxy);
      bus = createRedisBusFromClients(
        createBusRedis(redisUrl ?? '', () => undefined),
        subscriber,
      );
      await once(subscriber, 'ready');
    });

    afterEach(async () => {
      await bus.close();
      await proxy.close();
      direct.disconnect();
      expect(stderr).not.toHaveBeenCalled();
      stderr.mockRestore();
    });

    /** Waits until `condition` holds, polling. */
    async function until(condition: () => boolean, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error('timed out waiting');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    /** How many SUBSCRIBEs for `channel` reached Redis. */
    const subscribes = (channel: string | undefined) => subscribesTo(proxy, channel ?? '');

    /**
     * Gives a late SUBSCRIBE (such as ioredis's own resubscribe) time to be sent; then, on
     * a connection still up, waits for the reply to a PING sent behind it, so whatever the
     * subscriber sent before has passed the proxy.
     */
    async function settle() {
      await sleep(300);
      if (subscriber.status === 'ready') await subscriber.ping();
    }

    async function reconnect() {
      await proxy.stop();
      await until(() => subscriber.status !== 'ready');
      await proxy.start();
    }

    /** Subscribes `count` fresh channels, each counting its onResubscribed calls. */
    async function channels(count: number) {
      const made = Array.from({ length: count }, () => ({
        name: `board:${randomUUID()}`,
        resubscribed: 0,
        received: [] as BusMessage[],
        unsubscribe: (async () => undefined) as Unsubscribe,
      }));
      for (const channel of made) {
        channel.unsubscribe = await bus.subscribe(
          channel.name,
          (message) => channel.received.push(message),
          () => (channel.resubscribed += 1),
        );
      }
      await settle();
      expect(made.map((c) => subscribes(c.name))).toEqual(made.map(() => 1));
      return made;
    }

    it.each([1, 3])(
      'sends one SUBSCRIBE per channel (%i channels) on each of three reconnects, then delivers',
      async (count) => {
        const made = await channels(count);

        for (let round = 1; round <= 3; round += 1) {
          await reconnect();
          await until(() => made.every((c) => c.resubscribed === round));
          await settle();
          expect(made.map((c) => subscribes(c.name))).toEqual(made.map(() => 1 + round));
        }

        for (const channel of made) {
          const frame = Buffer.concat([Buffer.from([1]), Buffer.from('x'), Buffer.from([7])]);
          await direct.publish(channel.name, frame);
        }
        await until(() => made.every((c) => c.received.length === 1));
      },
    );

    it('subscribes once a channel a room subscribes to while the subscriber reconnects', async () => {
      const [old] = await channels(1);
      await proxy.stop();
      await until(() => subscriber.status === 'reconnecting');
      const fresh = `board:${randomUUID()}`;
      // 'connect' comes before the ready check's reply, so the SUBSCRIBE waits for 'ready'.
      const subscribed = new Promise((resolve, reject) =>
        subscriber.once('connect', () => {
          expect(subscriber.status).toBe('connect');
          bus.subscribe(fresh, () => undefined).then(resolve, reject);
        }),
      );
      await proxy.start();
      await subscribed;

      await until(() => old?.resubscribed === 1);
      await settle();
      expect(subscribes(fresh)).toBe(1);
      expect(subscribes(old?.name)).toBe(2);
    });

    it('does not subscribe again a channel unsubscribed before the reconnect', async () => {
      const [kept, gone] = await channels(2);
      await gone?.unsubscribe();
      await reconnect();
      await until(() => kept?.resubscribed === 1);
      await settle();
      expect(subscribes(kept?.name)).toBe(2);
      expect(subscribes(gone?.name)).toBe(1);
      expect(gone?.resubscribed).toBe(0);
    });

    it('closes mid-reconnect without subscribing again or telling anyone', async () => {
      const [channel] = await channels(1);
      await proxy.stop();
      await until(() => subscriber.status === 'reconnecting');
      await bus.close();
      await proxy.start();
      await settle();
      await settle();

      expect(subscriber.status).toBe('end');
      expect(subscribes(channel?.name)).toBe(1);
      expect(channel?.resubscribed).toBe(0);
    });
  },
);

/**
 * A channel whose first SUBSCRIBE a drop interrupts (#116): the reconnect's resubscribe
 * leaves it to that SUBSCRIBE. However long Redis stays away, the channel ends up either
 * subscribed and delivering (ioredis resent the SUBSCRIBE), or not subscribed at all (it
 * failed: timed out, then unsubscribed behind it, or flushed after the retries ran out).
 * Never subscribed without a handler, nor with a handler that hears nothing.
 */
describe.skipIf(!redisUrl)('redis bus SUBSCRIBE interrupted by a drop (#116)', () => {
  /** How long Redis stays away, from the drop to accepting connections again. */
  const DELAYS_MS = [0, 20, 50, 100, 150, 200, 300, 600];
  const RUNS_PER_DELAY = 3;
  const frame = Buffer.concat([Buffer.from([1]), Buffer.from('x'), Buffer.from([7])]);

  let direct: Redis;

  beforeAll(() => {
    direct = new Redis(redisUrl ?? '');
  });

  afterAll(() => {
    direct.disconnect();
  });

  async function numsub(channel: string): Promise<number> {
    const [, count] = (await direct.call('pubsub', 'numsub', channel)) as [string, number];
    return count;
  }

  /**
   * The first send of a SUBSCRIBE for `channel` gets the production command timeout, as
   * the one a drop interrupts must; every other command keeps NO_TIMEOUT_MS. The bus
   * sends it a tick after `subscribe()` is called, once the subscriber is ready.
   */
  function productionTimeoutFor(subscriber: Redis, channel: string) {
    const send = subscriber.sendCommand.bind(subscriber);
    let first = true;
    subscriber.sendCommand = (command, stream) => {
      if (!first || command.name !== 'subscribe' || !command.args.includes(channel)) {
        return send(command, stream);
      }
      first = false;
      subscriber.options.commandTimeout = REDIS_COMMAND_TIMEOUT_MS;
      try {
        return send(command, stream);
      } finally {
        subscriber.options.commandTimeout = NO_TIMEOUT_MS;
      }
    };
  }

  /**
   * One drop of `delayMs` while a SUBSCRIBE is in flight; returns its outcome. ioredis
   * waits a jittered 0.2 s or so before each reconnect attempt, so the SUBSCRIBE's
   * command timeout nearly always ends it before the retries run out; `retryMs` makes the
   * attempts that quick, so the retries run out first.
   */
  async function run(delayMs: number, retryMs?: number): Promise<string> {
    const proxy = await redisProxy(redisUrl ?? '');
    const subscriber = patientSubscriber(proxy);
    if (retryMs !== undefined) subscriber.options.retryStrategy = () => retryMs;
    const bus = createRedisBusFromClients(
      createBusRedis(redisUrl ?? '', () => undefined),
      subscriber,
    );
    try {
      await once(subscriber, 'ready');
      const old = `board:${randomUUID()}`;
      await bus.subscribe(old, () => undefined);
      const fresh = `board:${randomUUID()}`;
      productionTimeoutFor(subscriber, fresh);
      let received = 0;
      proxy.freeze();
      const outcome = bus
        .subscribe(fresh, () => (received += 1))
        .then(
          () => 'subscribed',
          (error: unknown) =>
            error instanceof Error ? error.name + ': ' + error.message : 'unknown',
        );
      await sleep(5);
      await proxy.stop();
      proxy.thaw();
      await sleep(delayMs);
      await proxy.start();
      const result = await outcome;
      while (subscriber.status !== 'ready') await sleep(10);
      // A resent SUBSCRIBE, or the UNSUBSCRIBE behind a timed-out one, went out on
      // 'ready', so it has run (and passed the proxy) once a PING sent after it is answered.
      await subscriber.ping();

      expect(await numsub(old), `old channel, ${result}`).toBe(1);
      // The frozen first SUBSCRIBE never reached Redis: the drop destroyed it. So what
      // reached Redis is ioredis's resend, plus the reconnect's resubscribe if it didn't
      // leave the channel to that SUBSCRIBE (Redis would hide the second one in NUMSUB).
      const sent = subscribesTo(proxy, fresh);
      if (result === 'subscribed') {
        expect(sent, 'SUBSCRIBEs that reached Redis').toBe(1);
        expect(await numsub(fresh)).toBe(1);
        await direct.publish(fresh, frame);
        const deadline = Date.now() + 10_000;
        while (received === 0 && Date.now() < deadline) await sleep(10);
        expect(received).toBe(1);
      } else {
        expect(sent, `SUBSCRIBEs that reached Redis, ${result}`).toBeLessThanOrEqual(1);
        expect(await numsub(fresh), result).toBe(0);
      }
      return result;
    } finally {
      await bus.close();
      await proxy.close();
    }
  }

  // 48 runs, 3 at a time: about 5 s alone, several times that on a shared machine (#205).
  it('ends subscribed and delivering, or not subscribed, for drops of 0 to 600 ms', async () => {
    const stderr = vi.spyOn(console, 'error');
    try {
      /** Outcomes of every delay, `RUNS_PER_DELAY` runs each, with these retries. */
      const outcomes = async (retryMs?: number) => {
        const all: string[] = [];
        // The runs of one delay together, the delays one after another: many runs at
        // once delay ioredis's reconnect timers against its command timeouts.
        for (const delay of DELAYS_MS) {
          const runs = Array.from({ length: RUNS_PER_DELAY }, () => run(delay, retryMs));
          all.push(...(await Promise.all(runs)));
        }
        return all;
      };
      const usual = await outcomes();
      const quick = await outcomes(20);
      // Every way the interrupted SUBSCRIBE can end is exercised.
      const seen = JSON.stringify({ usual, quick });
      expect(usual, seen).toContain('subscribed');
      expect(
        usual.some((o) => o.includes('Command timed out')),
        seen,
      ).toBe(true);
      expect(
        quick.some((o) => o.includes('max retries per request')),
        seen,
      ).toBe(true);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  }, 90_000);
});
