import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

/**
 * #116: after a reconnect, the bus alone subscribes its channels again, once each, and
 * tells their handlers when that SUBSCRIBE went through. A MONITOR connection on the real
 * Redis counts every SUBSCRIBE that reaches it; the bus's subscriber goes through a proxy
 * the test drops and restores.
 */
describe.skipIf(!redisUrl)('redis bus SUBSCRIBEs after a reconnect (#116)', () => {
  let proxy: TcpProxy;
  let monitor: Redis;
  let direct: Redis;
  let subscriber: Redis;
  let bus: Bus;
  /** Channel → how many SUBSCRIBEs for it reached Redis. */
  let subscribes: Map<string, number>;
  /** ECHO markers MONITOR has shown. */
  let seen: Set<string>;
  let stderr: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    stderr = vi.spyOn(console, 'error');
    subscribes = new Map();
    seen = new Set();
    proxy = await redisProxy(redisUrl ?? '');
    monitor = await new Redis(redisUrl ?? '').monitor();
    monitor.on('monitor', (_time: string, args: string[]) => {
      if (args[0]?.toLowerCase() === 'echo') seen.add(args[1] ?? '');
      if (args[0]?.toLowerCase() !== 'subscribe') return;
      for (const channel of args.slice(1))
        subscribes.set(channel, (subscribes.get(channel) ?? 0) + 1);
    });
    direct = new Redis(redisUrl ?? '');
    subscriber = createBusRedis(proxy.url, () => undefined);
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
    monitor.disconnect();
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  /** Waits until `condition` holds, polling. */
  async function until(condition: () => boolean, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /**
   * Lets any late SUBSCRIBE (such as ioredis's own resubscribe) reach Redis, then waits
   * until MONITOR has shown everything Redis ran until now, however slow its stream is.
   */
  async function settle() {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const marker = randomUUID();
    await direct.echo(marker);
    await until(() => seen.has(marker));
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
    expect(made.map((c) => subscribes.get(c.name))).toEqual(made.map(() => 1));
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
        expect(made.map((c) => subscribes.get(c.name))).toEqual(made.map(() => 1 + round));
      }

      for (const channel of made) {
        const frame = Buffer.concat([Buffer.from([1]), Buffer.from('x'), Buffer.from([7])]);
        await direct.publish(channel.name, frame);
      }
      await until(() => made.every((c) => c.received.length === 1));
    },
    20_000,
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
    expect(subscribes.get(fresh)).toBe(1);
    expect(subscribes.get(old?.name ?? '')).toBe(2);
  });

  it('does not subscribe again a channel unsubscribed before the reconnect', async () => {
    const [kept, gone] = await channels(2);
    await gone?.unsubscribe();
    await reconnect();
    await until(() => kept?.resubscribed === 1);
    await settle();
    expect(subscribes.get(kept?.name ?? '')).toBe(2);
    expect(subscribes.get(gone?.name ?? '')).toBe(1);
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
    expect(subscribes.get(channel?.name ?? '')).toBe(1);
    expect(channel?.resubscribed).toBe(0);
  });
});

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
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const frame = Buffer.concat([Buffer.from([1]), Buffer.from('x'), Buffer.from([7])]);

  let direct: Redis;
  let monitor: Redis;
  /** Channel → how many SUBSCRIBEs for it reached Redis, across every run. */
  const subscribes = new Map<string, number>();
  /** ECHO markers MONITOR has shown. */
  const echoed = new Set<string>();

  beforeAll(async () => {
    direct = new Redis(redisUrl ?? '');
    monitor = await new Redis(redisUrl ?? '').monitor();
    monitor.on('monitor', (_time: string, args: string[]) => {
      const command = args[0]?.toLowerCase();
      if (command === 'echo') echoed.add(args[1] ?? '');
      if (command !== 'subscribe') return;
      for (const channel of args.slice(1))
        subscribes.set(channel, (subscribes.get(channel) ?? 0) + 1);
    });
  });

  afterAll(() => {
    direct.disconnect();
    monitor.disconnect();
  });

  async function numsub(channel: string): Promise<number> {
    const [, count] = (await direct.call('pubsub', 'numsub', channel)) as [string, number];
    return count;
  }

  /** Waits until MONITOR has shown every command Redis ran before this call. */
  async function monitored() {
    const marker = randomUUID();
    await direct.echo(marker);
    while (!echoed.has(marker)) await sleep(5);
  }

  /**
   * One drop of `delayMs` while a SUBSCRIBE is in flight; returns its outcome. ioredis
   * waits a jittered 0.2 s or so before each reconnect attempt, so the SUBSCRIBE's
   * command timeout nearly always ends it before the retries run out; `retryMs` makes the
   * attempts that quick, so the retries run out first.
   */
  async function run(delayMs: number, retryMs?: number): Promise<string> {
    const proxy = await redisProxy(redisUrl ?? '');
    const subscriber = createBusRedis(proxy.url, () => undefined);
    // The test makes every drop itself: the socket timeout mustn't add one of its own
    // when a busy machine starves the event loop while the proxy is frozen.
    subscriber.options.socketTimeout = 30_000;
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
      // 'ready', so it has run once a PING sent after it is answered.
      await subscriber.ping();
      await monitored();

      expect(await numsub(old), `old channel, ${result}`).toBe(1);
      // The frozen first SUBSCRIBE never reached Redis: the drop destroyed it. So what
      // reached Redis is ioredis's resend, plus the reconnect's resubscribe if it didn't
      // leave the channel to that SUBSCRIBE (Redis would hide the second one in NUMSUB).
      const sent = subscribes.get(fresh) ?? 0;
      if (result === 'subscribed') {
        expect(sent, 'SUBSCRIBEs that reached Redis').toBe(1);
        expect(await numsub(fresh)).toBe(1);
        await direct.publish(fresh, frame);
        const deadline = Date.now() + 2_000;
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
  }, 20_000);
});
