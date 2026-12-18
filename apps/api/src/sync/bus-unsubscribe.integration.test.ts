import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { localRedisUrl } from '../test/redis';
import { redisProxy, type TcpProxy } from '../test/tcp-proxy';
import { createBusRedis, createRedisBusFromClients, type Unsubscribe } from './bus';

const redisUrl = localRedisUrl();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = Buffer.concat([Buffer.from([1]), Buffer.from('x'), Buffer.from([7])]);

/** Whether a drop interrupted a SUBSCRIBE for the channel, which ioredis resends on 'ready'. */
type Interrupted = 'resent subscribe' | 'none';
/** When the room closes: on a live connection that carries no bytes, or while reconnecting. */
type When = 'frozen' | 'offline';
/**
 * How the reconnect goes: quickly, or only after the retries run out, which flushes the
 * offline queue. While Redis refuses connections, ioredis flushes the commands a drop
 * interrupted along with it. While connections are accepted and then closed at once,
 * it keeps them, and resends them once a connection is ready.
 */
type Reconnect = 'refused' | 'accepted, then closed' | 'quick';
/** Whether a room opens the channel again, and when. */
type Fresh = 'none' | 'while reconnecting' | 'while connecting' | 'after ready';

interface Scenario {
  interrupted: Interrupted;
  when: When;
  reconnect: Reconnect;
  fresh: Fresh;
}

const scenarios: Scenario[] = [];
for (const interrupted of ['resent subscribe', 'none'] as const)
  for (const when of ['frozen', 'offline'] as const)
    for (const reconnect of ['refused', 'accepted, then closed', 'quick'] as const)
      for (const fresh of [
        'none',
        'while reconnecting',
        'while connecting',
        'after ready',
      ] as const)
        scenarios.push({ interrupted, when, reconnect, fresh });

const label = (s: Scenario) => `${s.interrupted}, ${s.when}, ${s.reconnect}, fresh: ${s.fresh}`;

/**
 * #137: a room-close UNSUBSCRIBE that doesn't go through, around a reconnect. Whenever it
 * is issued, however it ends and whether a room opens the channel again, the channel ends
 * subscribed exactly when a handler holds it, and delivers to that handler. The bus's
 * subscriber goes through a proxy the test freezes, drops and restores; the checks run
 * on the real Redis.
 */
describe.skipIf(!redisUrl)('redis bus room-close UNSUBSCRIBE around a reconnect (#137)', () => {
  let direct: Redis;
  let monitor: Redis;
  /** Commands MONITOR has shown, as `command channel`, and ECHO markers. */
  const commands: string[] = [];
  const echoed = new Set<string>();
  /** How each room-close UNSUBSCRIBE ended, by how the reconnect went. */
  const closedOutcomes: string[] = [];

  beforeAll(async () => {
    direct = new Redis(redisUrl ?? '');
    monitor = await new Redis(redisUrl ?? '').monitor();
    monitor.on('monitor', (_time: string, args: string[]) => {
      const command = args[0]?.toLowerCase();
      if (command === 'echo') echoed.add(args[1] ?? '');
      if (command === 'subscribe' || command === 'unsubscribe') {
        for (const channel of args.slice(1)) commands.push(`${command} ${channel}`);
      }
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

  async function until(condition: () => boolean, what: string, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
      await sleep(5);
    }
  }

  const outcome = (promise: Promise<unknown>) =>
    promise.then(
      () => 'ok',
      (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
    );

  async function setup() {
    const proxy = await redisProxy(redisUrl ?? '');
    const subscriber = createBusRedis(proxy.url, () => undefined);
    const bus = createRedisBusFromClients(
      createBusRedis(redisUrl ?? '', () => undefined),
      subscriber,
    );
    await once(subscriber, 'ready');
    return { proxy, subscriber, bus };
  }

  /** Drops the connection and refuses new ones until `proxy.start()`. */
  async function drop(proxy: TcpProxy, subscriber: Redis) {
    await proxy.stop();
    proxy.thaw();
    await until(() => subscriber.status === 'reconnecting', 'reconnecting');
  }

  /**
   * Leaves a SUBSCRIBE for the bus's channels in ioredis's queue of commands a drop
   * interrupted: a reconnect whose resubscribe goes out on a connection the proxy has
   * just frozen. The connection is left up and frozen.
   */
  async function interruptResubscribe(proxy: TcpProxy, subscriber: Redis) {
    await drop(proxy, subscriber);
    // Runs before the bus's own 'ready' listener sends the resubscribe.
    subscriber.prependOnceListener('ready', () => proxy.freeze());
    await proxy.start();
    await until(() => subscriber.status === 'ready', 'ready');
  }

  async function run(scenario: Scenario): Promise<void> {
    const { proxy, subscriber, bus } = await setup();
    const name = label(scenario);
    try {
      const channel = `board:${randomUUID()}`;
      let oldReceived = 0;
      const unsubscribe: Unsubscribe = await bus.subscribe(channel, () => (oldReceived += 1));

      if (scenario.interrupted === 'resent subscribe')
        await interruptResubscribe(proxy, subscriber);
      else if (scenario.when === 'frozen') proxy.freeze();

      // The retries run out within a few quick attempts, before the commands' timeout.
      if (scenario.reconnect !== 'quick') subscriber.options.retryStrategy = () => 5;
      let closed: Promise<string>;
      if (scenario.when === 'frozen') {
        closed = outcome(unsubscribe());
        // The UNSUBSCRIBE is written but never answered: it times out.
        expect(await closed, name).toBe('Command timed out');
        await drop(proxy, subscriber);
      } else {
        await drop(proxy, subscriber);
        closed = outcome(unsubscribe());
      }
      if (scenario.reconnect === 'accepted, then closed') {
        await proxy.stop();
        await proxy.start({ closeAtOnce: true });
      }
      if (scenario.reconnect !== 'quick') {
        // Flushed from the offline queue, or else timed out there first.
        expect(await closed, name).not.toBe('ok');
        await proxy.stop();
        await until(() => subscriber.status === 'reconnecting', 'reconnecting');
      }

      let fresh: Promise<string> | null = null;
      let freshReceived = 0;
      const openAgain = () => bus.subscribe(channel, () => (freshReceived += 1));
      if (scenario.fresh === 'while reconnecting') {
        fresh = outcome(openAgain());
        expect(await fresh, name).toBe('redis subscriber is reconnecting');
      }
      if (scenario.fresh === 'while connecting') {
        // 'connect' comes before the ready check's reply, so the SUBSCRIBE waits for 'ready'.
        fresh = new Promise((resolve) =>
          subscriber.once('connect', () => resolve(outcome(openAgain()))),
        );
      }
      await proxy.start();
      await until(() => subscriber.status === 'ready', 'ready');
      closedOutcomes.push(`${scenario.reconnect}: ${await closed}`);
      if (scenario.fresh === 'while connecting') expect(await fresh, name).toBe('ok');
      if (scenario.fresh === 'after ready') {
        fresh = outcome(openAgain());
        expect(await fresh, name).toBe('ok');
      }

      // Whatever the bus sent on 'ready' has run once a PING sent after it is answered.
      await sleep(50);
      await subscriber.ping();
      await monitored();

      const held = fresh !== null && (await fresh) === 'ok';
      expect(await numsub(channel), `${name}; ${commands.filter((c) => c.endsWith(channel))}`).toBe(
        held ? 1 : 0,
      );
      await direct.publish(channel, frame);
      if (held) await until(() => freshReceived === 1, `${name}: delivered`, 2_000);
      else await sleep(50);
      expect(oldReceived, name).toBe(0);
      expect(freshReceived, name).toBe(held ? 1 : 0);
    } finally {
      await bus.close();
      await proxy.close();
    }
  }

  it('ends subscribed exactly when a room holds the channel, in every scenario', async () => {
    const stderr = vi.spyOn(console, 'error');
    try {
      // A few at a time: many at once delay ioredis's timers against its timeouts.
      for (let i = 0; i < scenarios.length; i += 4) {
        await Promise.all(scenarios.slice(i, i + 4).map(run));
      }
      expect(stderr).not.toHaveBeenCalled();
      // The UNSUBSCRIBE was flushed from the offline queue at least once.
      expect(
        closedOutcomes.some((o) => o.startsWith('accepted') && o.includes('max retries')),
        closedOutcomes.join('\n'),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  }, 60_000);

  it('sends nothing for the channel after close() follows a failed room-close UNSUBSCRIBE', async () => {
    const { proxy, subscriber, bus } = await setup();
    try {
      const channel = `board:${randomUUID()}`;
      const unsubscribe = await bus.subscribe(channel, () => undefined);
      await interruptResubscribe(proxy, subscriber);
      subscriber.options.retryStrategy = () => 5;
      await drop(proxy, subscriber);
      const closed = outcome(unsubscribe());
      await proxy.stop();
      await proxy.start({ closeAtOnce: true });
      expect(await closed).not.toBe('ok');
      // Retrying every 5 ms, the retries run out again well within this: the offline
      // queue is empty, so close() doesn't wait for a reconnect (#204).
      await sleep(100);

      await bus.close();
      await monitored();
      const before = commands.length;
      await proxy.stop();
      await proxy.start();
      await sleep(300);
      await monitored();

      expect(subscriber.status).toBe('end');
      expect(commands.slice(before).filter((c) => c.endsWith(channel))).toEqual([]);
      expect(await numsub(channel)).toBe(0);
    } finally {
      await bus.close();
      await proxy.close();
    }
  });
});
