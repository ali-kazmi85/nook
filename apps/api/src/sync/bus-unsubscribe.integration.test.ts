import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { localRedisUrl } from '../test/redis';
import { redisProxy, type TcpProxy } from '../test/tcp-proxy';
import { REDIS_COMMAND_TIMEOUT_MS } from '../redis';
import { createBusRedis, createRedisBusFromClients, type Unsubscribe } from './bus';

const redisUrl = localRedisUrl();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = Buffer.concat([Buffer.from([1]), Buffer.from('x'), Buffer.from([7])]);

/** Whether a drop interrupted a SUBSCRIBE for the channel, which ioredis resends on 'ready'. */
type Interrupted = 'resent subscribe' | 'none';
/** When the room closes: on a live connection that carries no bytes, or while reconnecting. */
type When = 'frozen' | 'offline';
/**
 * How the reconnect goes. The retries run out (ioredis flushes its offline queue) while
 * Redis refuses connections, when ioredis flushes the commands a drop interrupted along
 * with it, or while connections are accepted and closed at once, when it keeps them and
 * resends them on 'ready'. Or the UNSUBSCRIBE times out in the offline queue, which still
 * sends it on 'ready'. Or Redis is back before anything gives up.
 */
type Reconnect =
  'refused, flushed' | 'accepted then closed, flushed' | 'timed out offline' | 'quick';
/**
 * Whether a room opens the channel again, and when. `in flight` sends its SUBSCRIBE on
 * the frozen connection after the UNSUBSCRIBE timed out; the drop interrupts it.
 */
type Fresh = 'none' | 'while reconnecting' | 'while connecting' | 'after ready' | 'in flight';

interface Scenario {
  interrupted: Interrupted;
  when: When;
  reconnect: Reconnect;
  fresh: Fresh;
}

const RECONNECTS: Reconnect[] = [
  'refused, flushed',
  'accepted then closed, flushed',
  'timed out offline',
  'quick',
];
const scenarios: Scenario[] = [];
for (const interrupted of ['resent subscribe', 'none'] as const)
  for (const when of ['frozen', 'offline'] as const)
    for (const reconnect of RECONNECTS)
      for (const fresh of [
        'none',
        'while reconnecting',
        'while connecting',
        'after ready',
        'in flight',
      ] as const)
        if (fresh !== 'in flight' || when === 'frozen')
          scenarios.push({ interrupted, when, reconnect, fresh });

const label = (s: Scenario) => `${s.interrupted}, ${s.when}, ${s.reconnect}, fresh: ${s.fresh}`;

/**
 * The subscriber's socket and command timeouts, longer than any test. The test makes every
 * drop and every timeout itself: on a busy machine, the production timers would fail
 * steps that are meant to succeed.
 */
const NO_TIMEOUT_MS = 30_000;

/**
 * #137: a room-close UNSUBSCRIBE that doesn't go through, around a reconnect. Whenever it
 * is issued, however it ends and whether a room opens the channel again, the channel ends
 * subscribed exactly when a handler holds it, and delivers to that handler. The bus's
 * subscriber goes through a proxy the test freezes, drops and restores; the checks run
 * on the real Redis.
 */
describe.skipIf(!redisUrl)('redis bus room-close UNSUBSCRIBE around a reconnect (#137)', () => {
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
    subscriber.options.socketTimeout = NO_TIMEOUT_MS;
    subscriber.options.commandTimeout = NO_TIMEOUT_MS;
    // Every command the subscriber is given, as `name args`, resends by ioredis included.
    // Unlike MONITOR, this keeps up however busy the machine and Redis are.
    const sent: string[] = [];
    const sendCommand = subscriber.sendCommand.bind(subscriber);
    subscriber.sendCommand = (command, stream) => {
      sent.push([command.name, ...command.args].join(' '));
      return sendCommand(command, stream);
    };
    const bus = createRedisBusFromClients(
      createBusRedis(redisUrl ?? '', () => undefined),
      subscriber,
    );
    await once(subscriber, 'ready');
    return { proxy, subscriber, bus, sent };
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

  /** Sends the room-close UNSUBSCRIBE with the production command timeout, to time out. */
  function timingOut(subscriber: Redis, unsubscribe: Unsubscribe): Promise<string> {
    subscriber.options.commandTimeout = REDIS_COMMAND_TIMEOUT_MS;
    try {
      return outcome(unsubscribe());
    } finally {
      subscriber.options.commandTimeout = NO_TIMEOUT_MS;
    }
  }

  /** Counts 'reconnecting' events from now: the third one comes after the retries ran out. */
  function reconnects(subscriber: Redis) {
    let count = 0;
    subscriber.on('reconnecting', () => (count += 1));
    return () => count;
  }

  async function run(scenario: Scenario): Promise<void> {
    const { proxy, subscriber, bus, sent } = await setup();
    const name = label(scenario);
    const { when, reconnect } = scenario;
    try {
      const channel = `board:${randomUUID()}`;
      let oldReceived = 0;
      const unsubscribe: Unsubscribe = await bus.subscribe(channel, () => (oldReceived += 1));

      if (scenario.interrupted === 'resent subscribe')
        await interruptResubscribe(proxy, subscriber);
      else if (when === 'frozen') proxy.freeze();

      // Quick attempts run out of retries; slow ones let a queued command time out first.
      if (reconnect === 'timed out offline') subscriber.options.retryStrategy = () => 200;
      else if (reconnect !== 'quick') subscriber.options.retryStrategy = () => 5;
      const attempts = reconnects(subscriber);

      let fresh: Promise<string> | null = null;
      let freshReceived = 0;
      const openAgain = () => outcome(bus.subscribe(channel, () => (freshReceived += 1)));

      let closed: Promise<string>;
      if (when === 'frozen') {
        closed = timingOut(subscriber, unsubscribe);
        // The UNSUBSCRIBE is written but never answered: it times out.
        expect(await closed, name).toBe('Command timed out');
        if (scenario.fresh === 'in flight') fresh = openAgain();
        await drop(proxy, subscriber);
      } else {
        await drop(proxy, subscriber);
        closed =
          reconnect === 'timed out offline'
            ? timingOut(subscriber, unsubscribe)
            : outcome(unsubscribe());
      }
      if (reconnect === 'accepted then closed, flushed') {
        await proxy.stop();
        await proxy.start({ closeAtOnce: true });
      }
      if (reconnect.endsWith('flushed')) {
        await until(() => attempts() >= 3, 'retries run out');
        if (when === 'offline') expect(await closed, name).toContain('max retries per request');
        await proxy.stop();
      }
      if (reconnect === 'timed out offline' && when === 'offline') {
        expect(await closed, name).toBe('Command timed out');
      }
      await until(() => subscriber.status === 'reconnecting', 'reconnecting');

      if (scenario.fresh === 'while reconnecting') {
        fresh = openAgain();
        expect(await fresh, name).toBe('redis subscriber is reconnecting');
      }
      if (scenario.fresh === 'while connecting') {
        // 'connect' comes before the ready check's reply, so the SUBSCRIBE waits for 'ready'.
        fresh = new Promise((resolve) => subscriber.once('connect', () => resolve(openAgain())));
      }
      await proxy.start();
      await until(() => subscriber.status === 'ready', 'ready');
      if (when === 'offline' && reconnect !== 'quick') expect(await closed, name).not.toBe('ok');
      if (when === 'offline' && reconnect === 'quick') expect(await closed, name).toBe('ok');
      if (scenario.fresh === 'while connecting') expect(await fresh, name).toBe('ok');
      // Only refused connections flush the SUBSCRIBE in flight; otherwise ioredis resends it.
      if (scenario.fresh === 'in flight') {
        const expected = reconnect === 'refused, flushed' ? 'max retries' : 'ok';
        expect(await fresh, name).toContain(expected);
      }
      if (scenario.fresh === 'after ready') {
        fresh = openAgain();
        expect(await fresh, name).toBe('ok');
      }

      // Whatever the bus sent on 'ready' has run once a PING sent after it is answered.
      await sleep(50);
      await subscriber.ping();

      const held = fresh !== null && (await fresh) === 'ok';
      expect(await numsub(channel), `${name}; ${sent.filter((c) => c.endsWith(channel))}`).toBe(
        held ? 1 : 0,
      );
      await direct.publish(channel, frame);
      if (held) await until(() => freshReceived === 1, `${name}: delivered`, 2_000);
      else await sleep(50);
      expect(oldReceived, name).toBe(0);
      expect(freshReceived, name).toBe(held ? 1 : 0);
    } finally {
      await bus.close();
      subscriber.disconnect();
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
    } finally {
      stderr.mockRestore();
    }
  }, 60_000);

  /**
   * AC5. Two ways the room-close UNSUBSCRIBE fails before close(): flushed after the
   * retries ran out, so close() finds an empty offline queue and disconnects; or timed
   * out while it still waits in the offline queue, so ioredis queues the QUIT behind it,
   * flushes both, and the subscriber reconnects after close() (#204).
   */
  it.each(['flushed', 'timed out in the offline queue'] as const)(
    'sends nothing for the channel after close() follows a room-close UNSUBSCRIBE %s',
    async (failure) => {
      const { proxy, subscriber, bus, sent } = await setup();
      try {
        const channel = `board:${randomUUID()}`;
        const unsubscribe = await bus.subscribe(channel, () => undefined);
        if (failure === 'flushed') {
          await interruptResubscribe(proxy, subscriber);
          subscriber.options.retryStrategy = () => 5;
          const attempts = reconnects(subscriber);
          await drop(proxy, subscriber);
          const closed = outcome(unsubscribe());
          await proxy.stop();
          await proxy.start({ closeAtOnce: true });
          expect(await closed).toContain('max retries per request');
          await until(() => attempts() >= 3, 'retries run out');
        } else {
          subscriber.options.retryStrategy = () => 200;
          await drop(proxy, subscriber);
          expect(await timingOut(subscriber, unsubscribe)).toBe('Command timed out');
        }

        await bus.close();
        const before = sent.length;
        await proxy.stop();
        await proxy.start();
        if (failure === 'flushed') {
          await sleep(300);
          expect(subscriber.status).toBe('end');
        } else {
          // The QUIT went with the flush: ioredis reconnects anyway (#204).
          await until(() => subscriber.status === 'ready', 'ready');
          await sleep(50);
          await subscriber.ping();
        }

        expect(sent.slice(before).filter((c) => c.endsWith(channel))).toEqual([]);
        expect(await numsub(channel)).toBe(0);
      } finally {
        await bus.close();
        subscriber.disconnect();
        await proxy.close();
      }
    },
    20_000,
  );
});
