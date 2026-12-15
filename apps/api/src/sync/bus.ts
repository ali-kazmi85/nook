import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';

/** A relayed frame, tagged with the gateway instance that published it. */
export interface BusMessage {
  origin: string;
  data: Uint8Array;
}

export type BusHandler = (message: BusMessage) => void;
export type Unsubscribe = () => Promise<void>;

/** Cross-instance fan-out (ADR-003). Redis in deployments, in-process otherwise. */
export interface Bus {
  subscribe(channel: string, handler: BusHandler): Promise<Unsubscribe>;
  publish(channel: string, message: BusMessage): Promise<void>;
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
      emitter.emit(channel, message);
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

/**
 * Redis pub/sub bus. One connection publishes; a second one is in subscriber
 * mode. Each channel is SUBSCRIBEd once per instance, however many sockets use it.
 */
export function createRedisBus(
  url: string,
  onError: (error: unknown) => void = (error) =>
    console.log(JSON.stringify({ event: 'bus_frame_invalid', error: String(error) })),
): Bus {
  const publisher = new Redis(url, { maxRetriesPerRequest: 2 });
  const subscriber = new Redis(url, { maxRetriesPerRequest: 2 });
  const handlers = new Map<string, Set<BusHandler>>();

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
    for (const handler of set) handler(message);
  });

  return {
    async subscribe(channel, handler) {
      let set = handlers.get(channel);
      if (!set) {
        set = new Set();
        handlers.set(channel, set);
        await subscriber.subscribe(channel);
      }
      set.add(handler);
      return async () => {
        const current = handlers.get(channel);
        if (!current?.delete(handler) || current.size > 0) return;
        handlers.delete(channel);
        await subscriber.unsubscribe(channel);
      };
    },
    async publish(channel, message) {
      await publisher.publish(channel, encodeBusMessage(message));
    },
    async close() {
      handlers.clear();
      await Promise.allSettled([publisher.quit(), subscriber.quit()]);
    },
  };
}

/** Redis when `REDIS_URL` is set and non-empty, otherwise the in-process bus. */
export function createBusFromEnv(env: NodeJS.ProcessEnv = process.env): Bus {
  return env.REDIS_URL ? createRedisBus(env.REDIS_URL) : createMemoryBus();
}
