import { errorSummary } from '../log';
import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';
import { isCommandTimeout, REDIS_TIMEOUTS } from '../redis';

/** A relayed frame, tagged with the gateway instance that published it. */
export interface BusMessage {
  origin: string;
  data: Uint8Array;
}

export type BusHandler = (message: BusMessage) => void;
export type Unsubscribe = () => Promise<void>;

/** Cross-instance fan-out (ADR-003). Redis in deployments, in-process otherwise. */
export interface Bus {
  /**
   * `onResubscribed` runs once the channel is subscribed again after the bus lost its
   * subscription to it, e.g. a Redis reconnect. Messages published in between were
   * never delivered (#90). A bus that can't lose its subscription never calls it.
   */
  subscribe(
    channel: string,
    handler: BusHandler,
    onResubscribed?: () => void,
  ): Promise<Unsubscribe>;
  /**
   * Resolves to how many subscriptions received the message, counting this bus's
   * own subscription to the channel if it has one (Redis PUBLISH semantics, #36).
   */
  publish(channel: string, message: BusMessage): Promise<number>;
  close(): Promise<void>;
}

/** In-process bus for local dev and tests, used when `REDIS_URL` is unset. */
export function createMemoryBus(): Bus {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  return {
    async subscribe(channel, handler) {
      emitter.on(channel, handler);
      return async () => {
        emitter.off(channel, handler);
      };
    },
    async publish(channel, message) {
      const receivers = emitter.listenerCount(channel);
      emitter.emit(channel, message);
      return receivers;
    },
    async close() {
      emitter.removeAllListeners();
    },
  };
}

/** Wire format on Redis: [origin length: u8][origin utf8][payload]. */
export function encodeBusMessage({ origin, data }: BusMessage): Buffer {
  const originBytes = Buffer.from(origin, 'utf8');
  if (originBytes.length > 255) throw new Error('bus origin too long');
  return Buffer.concat([Buffer.from([originBytes.length]), originBytes, data]);
}

export function decodeBusMessage(frame: Buffer): BusMessage {
  const length = frame[0];
  if (length === undefined || frame.length < 1 + length) throw new Error('malformed bus frame');
  return {
    origin: frame.subarray(1, 1 + length).toString('utf8'),
    data: frame.subarray(1 + length),
  };
}

/** The ioredis calls the bus makes; tests substitute fakes. */
export type RedisPublisher = Pick<Redis, 'publish' | 'quit'>;
export type RedisSubscriber = Pick<
  Redis,
  'subscribe' | 'unsubscribe' | 'on' | 'once' | 'off' | 'quit' | 'status'
>;

/**
 * How long a SUBSCRIBE waits for a subscriber connection that is still connecting,
 * such as on a cold instance, before it fails (#106). Same as the socket slots' wait.
 */
export const BUS_READY_TIMEOUT_MS = 500;

/** Thrown by a Redis bus SUBSCRIBE while its subscriber connection is down (#106). */
export class BusUnavailableError extends Error {
  constructor(status: string) {
    super(`redis subscriber is ${status}`);
    this.name = 'BusUnavailableError';
  }
}

/** ioredis states in which a connection attempt is in progress. */
const CONNECTING = new Set(['connecting', 'connect']);

/**
 * Resolves once the connection attempt in progress on `subscriber` makes it ready.
 * Rejects when that attempt fails, or after `timeoutMs`.
 */
function attemptReady(subscriber: RedisSubscriber, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      subscriber.off('ready', done);
      subscriber.off('close', done);
      subscriber.off('end', done);
      if (subscriber.status === 'ready') resolve();
      else reject(new BusUnavailableError(subscriber.status));
    };
    const timer = setTimeout(done, timeoutMs);
    subscriber.once('ready', done);
    subscriber.once('close', done);
    subscriber.once('end', done);
  });
}

const logInvalidFrame = (error: unknown) =>
  console.log(JSON.stringify({ event: 'bus_frame_invalid', ...errorSummary(error) }));

/** Which of the bus's two connections an error came from. */
export type BusConnection = 'publisher' | 'subscriber';

/** A bus connection logs at most one `bus_redis_error` per this long (#116). */
export const BUS_REDIS_ERROR_LOG_INTERVAL_MS = 10_000;

/**
 * An `'error'` listener for one bus connection (#116). It logs a `bus_redis_error` at
 * most once per `intervalMs`: while Redis is down or frozen, ioredis emits an error per
 * reconnect attempt and per timeout. The next logged line counts the ones left out.
 */
export function busRedisErrorLog(
  connection: BusConnection,
  log: (event: Record<string, unknown>) => void = (event) => console.log(JSON.stringify(event)),
  now: () => number = Date.now,
  intervalMs = BUS_REDIS_ERROR_LOG_INTERVAL_MS,
): (error: unknown) => void {
  let lastLogged = -Infinity;
  let suppressed = 0;
  return (error) => {
    const at = now();
    if (at - lastLogged < intervalMs) {
      suppressed += 1;
      return;
    }
    lastLogged = at;
    log({ event: 'bus_redis_error', connection, ...errorSummary(error), suppressed });
    suppressed = 0;
  };
}

/**
 * One of the bus's two connections. The timeouts bound a PUBLISH or SUBSCRIBE on a
 * connection that still reports ready while Redis has stopped answering (#128).
 * `autoResubscribe` is off: the bus subscribes its channels again itself after a
 * reconnect, and tells their handlers once that SUBSCRIBE went through (#90, #116).
 * Without an `'error'` listener, ioredis prints each connection error's stack (#116).
 */
export function createBusRedis(url: string, onError: (error: unknown) => void): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 2,
    autoResubscribe: false,
    ...REDIS_TIMEOUTS,
  });
  redis.on('error', onError);
  return redis;
}

/**
 * Redis pub/sub bus. One connection publishes; a second one is in subscriber
 * mode. Each channel is SUBSCRIBEd once per instance, however many sockets use it.
 */
export function createRedisBus(url: string, onError = logInvalidFrame): Bus {
  return createRedisBusFromClients(
    createBusRedis(url, busRedisErrorLog('publisher')),
    createBusRedis(url, busRedisErrorLog('subscriber')),
    onError,
  );
}

/**
 * `subscribe` rejects with `BusUnavailableError` while the subscriber connection is
 * down, and waits at most `readyTimeoutMs` for one that is still connecting (#106).
 */
export function createRedisBusFromClients(
  publisher: RedisPublisher,
  subscriber: RedisSubscriber,
  onError = logInvalidFrame,
  readyTimeoutMs = BUS_READY_TIMEOUT_MS,
): Bus {
  /** The wait for a connection attempt in progress, shared by every SUBSCRIBE during it. */
  let connecting: Promise<void> | null = null;
  /**
   * Set by `close()`. A closed bus sends no command, also while its subscriber stays
   * up after a QUIT that failed (#137, #204): no UNSUBSCRIBE of an abandoned channel,
   * SUBSCRIBE or PUBLISH. Resubscribes need no check, as `close()` drops every handler.
   */
  let closed = false;

  /**
   * Resolves once the subscriber is ready. Rejects at once when it isn't connecting
   * (e.g. it is waiting to reconnect after Redis went away), when the attempt in
   * progress fails, or after `readyTimeoutMs`. Without this, a SUBSCRIBE would wait
   * in ioredis's offline queue until its retries ran out: up to about 15 s (#106).
   */
  function whenReady(): Promise<void> {
    if (subscriber.status === 'ready') return Promise.resolve();
    if (!CONNECTING.has(subscriber.status)) {
      return Promise.reject(new BusUnavailableError(subscriber.status));
    }
    connecting ??= attemptReady(subscriber, readyTimeoutMs).finally(() => {
      connecting = null;
    });
    return connecting;
  }

  /** Per channel, each handler and what it runs once the channel is subscribed again. */
  const handlers = new Map<string, Map<BusHandler, (() => void) | undefined>>();
  /** SUBSCRIBEs in flight; later subscribers to the channel wait for the same one. */
  const subscribing = new Map<string, Promise<unknown>>();

  /**
   * True from a lost subscriber connection until its channels are subscribed again.
   * ioredis reports 'ready' before it re-sends SUBSCRIBE, so the status alone isn't enough.
   */
  let resubscribing = false;
  let connection = 0;
  subscriber.on('close', () => {
    connection += 1;
    resubscribing = true;
  });
  /**
   * Channels Redis may hold a subscription to with no handler: their SUBSCRIBE timed
   * out (#128), or the UNSUBSCRIBE that dropped their last handler failed (#137). A
   * SUBSCRIBE a drop interrupted may still run, as ioredis resends it on 'ready', while
   * an UNSUBSCRIBE flushed from its offline queue never does. So the channels without
   * a handler are unsubscribed again on every 'ready', until an UNSUBSCRIBE goes
   * through or a SUBSCRIBE with a handler succeeds.
   */
  const abandoned = new Set<string>();

  /** Unsubscribes an abandoned channel. Queued behind its SUBSCRIBE on the connection. */
  function forget(channel: string) {
    if (closed) return;
    subscriber.unsubscribe(channel).then(
      () => abandoned.delete(channel),
      () => undefined,
    );
  }

  /**
   * Subscribes the handlers' channels again after the subscriber reconnected (#90). On
   * failure the flag stays set (counting itself errs towards publishing). A dropped
   * connection retries on the next reconnect, whose resubscribe then tells the handlers.
   * A timeout on a connection still up gets no reconnect, so it tries again here (#128).
   */
  function resubscribe(current: number) {
    // A channel whose first SUBSCRIBE is still under way gets that SUBSCRIBE: ioredis
    // resends it if the drop interrupted it, and one waiting for 'ready' sends it then.
    // Its handlers aren't registered before it resolves, so nobody misses a signal.
    const channels = [...handlers.keys()].filter((channel) => !subscribing.has(channel));
    if (channels.length === 0) {
      resubscribing = false;
      return;
    }
    subscriber.subscribe(...channels).then(
      () => {
        if (current !== connection) return;
        resubscribing = false;
        for (const channel of channels) {
          for (const onResubscribed of handlers.get(channel)?.values() ?? []) onResubscribed?.();
        }
      },
      (error: unknown) => {
        if (current === connection && isCommandTimeout(error)) resubscribe(current);
      },
    );
  }

  // ioredis emits 'ready' after it has resent the commands a drop interrupted.
  subscriber.on('ready', () => {
    for (const channel of abandoned) if (!handlers.has(channel)) forget(channel);
    if (resubscribing) resubscribe(connection);
  });

  subscriber.on('messageBuffer', (channelBuffer: Buffer, frame: Buffer) => {
    const set = handlers.get(channelBuffer.toString('utf8'));
    if (!set) return;
    let message: BusMessage;
    try {
      message = decodeBusMessage(frame);
    } catch (error) {
      // Anyone with Redis access can publish here; one bad frame must not crash the instance.
      onError(error);
      return;
    }
    for (const handler of set.keys()) handler(message);
  });

  return {
    async subscribe(channel, handler, onResubscribed) {
      let set = handlers.get(channel);
      if (!set) {
        const fresh = new Map<BusHandler, (() => void) | undefined>();
        set = fresh;
        handlers.set(channel, fresh);
        const subscribed = whenReady().then(() => {
          if (closed) throw new BusUnavailableError('closed');
          return subscriber.subscribe(channel);
        });
        subscribing.set(channel, subscribed);
        try {
          await subscribed;
          abandoned.delete(channel);
        } catch (error) {
          // Forget the channel, so the next subscriber tries SUBSCRIBE again.
          if (handlers.get(channel) === fresh) {
            handlers.delete(channel);
            // A SUBSCRIBE that timed out may still reach Redis. Undo it right behind it
            // on the same connection, so nobody stays subscribed without a handler (#128).
            if (isCommandTimeout(error)) {
              abandoned.add(channel);
              forget(channel);
            }
          }
          throw error;
        } finally {
          subscribing.delete(channel);
        }
      } else {
        await subscribing.get(channel);
      }
      set.set(handler, onResubscribed);
      return async () => {
        const current = handlers.get(channel);
        if (!current?.delete(handler) || current.size > 0) return;
        handlers.delete(channel);
        try {
          await subscriber.unsubscribe(channel);
        } catch (error) {
          abandoned.add(channel);
          throw error;
        }
      };
    },
    async publish(channel, message) {
      if (closed) throw new Error('bus is closed');
      const receivers = await publisher.publish(channel, encodeBusMessage(message));
      // While this bus's own subscriber reconnects, Redis doesn't count it. Count it
      // anyway, or a single peer would read as nobody else listening (#36).
      const reconnecting =
        handlers.has(channel) && (resubscribing || subscriber.status !== 'ready');
      return reconnecting ? receivers + 1 : receivers;
    },
    async close() {
      closed = true;
      handlers.clear();
      await Promise.allSettled([publisher.quit(), subscriber.quit()]);
    },
  };
}

/** Redis when `REDIS_URL` is set and non-empty, otherwise the in-process bus. */
export function createBusFromEnv(env: NodeJS.ProcessEnv = process.env): Bus {
  return env.REDIS_URL ? createRedisBus(env.REDIS_URL) : createMemoryBus();
}
