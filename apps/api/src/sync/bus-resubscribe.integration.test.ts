import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('subscribes once a channel whose first SUBSCRIBE the drop interrupted', async () => {
    await channels(1);
    proxy.freeze();
    const fresh = `board:${randomUUID()}`;
    const subscribed = bus.subscribe(fresh, () => undefined).catch(() => 'failed');
    await proxy.stop();
    proxy.thaw();
    await proxy.start();
    await subscribed;
    await until(() => subscriber.status === 'ready');
    await settle();

    expect(subscribes.get(fresh)).toBe(1);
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
