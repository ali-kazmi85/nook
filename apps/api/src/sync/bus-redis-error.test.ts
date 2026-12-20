import net from 'node:net';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUS_REDIS_ERROR_LOG_INTERVAL_MS,
  busRedisErrorLog,
  createBusRedis,
  createRedisBus,
  type Bus,
  type BusConnection,
} from './bus';

const INTERVAL = BUS_REDIS_ERROR_LOG_INTERVAL_MS;

function errorOf(kind: string): Error {
  switch (kind) {
    case 'ECONNRESET':
      return Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    case 'ECONNREFUSED':
      return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
        code: 'ECONNREFUSED',
      });
    case 'WRONGPASS':
      return Object.assign(new Error('WRONGPASS invalid username-password pair'), {
        name: 'ReplyError',
      });
    case 'timeout':
      return new Error('Command timed out');
    default:
      return new Error('something else');
  }
}
const KINDS = ['ECONNRESET', 'ECONNREFUSED', 'WRONGPASS', 'timeout', 'other'];

describe('busRedisErrorLog (#116)', () => {
  function logger(connection: BusConnection = 'subscriber') {
    let time = 0;
    const lines: Record<string, unknown>[] = [];
    const log = busRedisErrorLog(
      connection,
      (line) => lines.push(line),
      () => time,
    );
    return { log, lines, advance: (ms: number) => (time += ms) };
  }

  it.each(KINDS.flatMap((kind) => (['publisher', 'subscriber'] as const).map((c) => [kind, c])))(
    'logs a %s error on the %s as one structured line',
    (kind, connection) => {
      const { log, lines } = logger(connection as BusConnection);
      const error = errorOf(kind);
      log(error);
      expect(lines).toEqual([
        {
          event: 'bus_redis_error',
          connection,
          error_code: (error as { code?: string }).code ?? error.name,
          error: error.message,
          suppressed: 0,
        },
      ]);
    },
  );

  it('logs one line for a burst, and counts the rest on the next line after the interval', () => {
    const { log, lines, advance } = logger();
    for (const kind of KINDS) log(errorOf(kind));
    expect(lines).toHaveLength(1);

    advance(INTERVAL - 1);
    log(errorOf('other'));
    expect(lines).toHaveLength(1);

    advance(1);
    log(errorOf('WRONGPASS'));
    expect(lines.map((l) => l.suppressed)).toEqual([0, 5]);
    expect(lines[1]).toMatchObject({ error: errorOf('WRONGPASS').message });

    advance(INTERVAL * 3);
    log(errorOf('timeout'));
    expect(lines.map((l) => l.suppressed)).toEqual([0, 5, 0]);
  });

  it('limits the publisher and the subscriber independently', () => {
    let time = 0;
    const lines: Record<string, unknown>[] = [];
    const sink = (line: Record<string, unknown>) => lines.push(line);
    const publisher = busRedisErrorLog('publisher', sink, () => time);
    const subscriber = busRedisErrorLog('subscriber', sink, () => time);
    publisher(errorOf('ECONNRESET'));
    publisher(errorOf('ECONNRESET'));
    subscriber(errorOf('ECONNRESET'));
    time += 1;
    subscriber(errorOf('ECONNREFUSED'));
    expect(lines.map((l) => l.connection)).toEqual(['publisher', 'subscriber']);
  });

  /** mulberry32: a small deterministic PRNG, so a failing seed can be replayed. */
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
  }

  it('over 300 seeded sequences of errors on both connections, logs exactly the reference', () => {
    const steps = [0, 1, INTERVAL - 1, INTERVAL, INTERVAL + 1, 3 * INTERVAL];
    let reported = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = rng(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
      let time = 0;
      const lines: Record<string, unknown>[] = [];
      const logs = {
        publisher: busRedisErrorLog(
          'publisher',
          (l) => lines.push(l),
          () => time,
        ),
        subscriber: busRedisErrorLog(
          'subscriber',
          (l) => lines.push(l),
          () => time,
        ),
      };
      const expected: { connection: string; suppressed: number }[] = [];
      const model = {
        publisher: { last: -Infinity, dropped: 0 },
        subscriber: { last: -Infinity, dropped: 0 },
      };
      const count = 1 + Math.floor(random() * 40);
      for (let i = 0; i < count; i += 1) {
        time += pick(steps);
        const connection = pick(['publisher', 'subscriber'] as const);
        const state = model[connection];
        if (time - state.last >= INTERVAL) {
          expected.push({ connection, suppressed: state.dropped });
          state.last = time;
          state.dropped = 0;
        } else {
          state.dropped += 1;
        }
        logs[connection](errorOf(pick(KINDS)));
      }
      const got = lines.map(({ connection, suppressed }) => ({ connection, suppressed }));
      expect(got, `seed ${seed}`).toEqual(expected);
      reported += expected.filter((line) => line.suppressed > 0).length;
    }
    // The sequences do reach the interesting cases: lines that report dropped errors.
    expect(reported).toBeGreaterThan(300);
  });
});

/** A TCP server standing in for Redis; `onSocket` decides how it misbehaves. */
async function fakeRedis(onSocket: (socket: net.Socket) => void) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    onSocket(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Replies `reply` to every chunk it receives. */
const replying = (reply: string) => (socket: net.Socket) =>
  socket.on('data', () => socket.write(reply));

interface ErrorCase {
  kind: string;
  /** Starts the misbehaving server and returns the URL to it. */
  start: () => Promise<{ url: string; close: () => Promise<void> }>;
  matches: (line: Record<string, unknown>) => boolean;
}

/** Credentials in every case's URL, which no logged line may carry. */
const SECRET = 'nope-s3cret';
const AUTH = `default:${SECRET}@`;

const served = (onSocket: (socket: net.Socket) => void) => async () => {
  const server = await fakeRedis(onSocket);
  return { url: `redis://${AUTH}127.0.0.1:${server.port}`, close: server.close };
};

const CASES: ErrorCase[] = [
  {
    kind: 'ECONNREFUSED',
    start: async () => {
      // A port that was just free: nothing listens on it.
      const server = await fakeRedis(() => undefined);
      await server.close();
      return { url: `redis://${AUTH}127.0.0.1:${server.port}`, close: async () => undefined };
    },
    matches: (line) => line.error_code === 'ECONNREFUSED',
  },
  {
    kind: 'ECONNRESET',
    start: served((socket) => socket.resetAndDestroy()),
    matches: (line) => line.error_code === 'ECONNRESET',
  },
  {
    kind: 'WRONGPASS',
    start: served(replying('-WRONGPASS invalid username-password pair\r\n')),
    matches: (line) => String(line.error).includes('WRONGPASS'),
  },
  {
    kind: 'timeout (a server that never answers)',
    start: served(() => undefined),
    matches: (line) => /timed out|timeout/i.test(String(line.error)),
  },
  {
    kind: 'other (an error reply)',
    start: served(replying('-ERR boom\r\n')),
    matches: (line) => String(line.error).includes('ERR boom'),
  },
];

/**
 * The errors come from real connections, reconnect timers and (for a server that never
 * answers) the 2 s socket timeout: a second or two alone, more on a machine shared with
 * other test runs (#205). Hence the waits below and the test timeout past Vitest's 5 s.
 */
describe('bus connections that hit Redis errors (#116)', { timeout: 20_000 }, () => {
  let cleanup: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const step of cleanup.reverse()) await step();
    cleanup = [];
    vi.restoreAllMocks();
  });

  /**
   * Waits until `condition` holds, or at most `timeoutMs`; the test asserts after. Under
   * the 10 s log interval, so a burst it waits for is still one interval.
   */
  async function until(condition: () => boolean, timeoutMs = 8_000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it.each(CASES)(
    'logs a $kind error on the publisher and the subscriber, and prints no unhandled error',
    async ({ start, matches }) => {
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const lines: Record<string, unknown>[] = [];
      vi.spyOn(console, 'log').mockImplementation((text: unknown) => {
        lines.push(JSON.parse(String(text)) as Record<string, unknown>);
      });
      const server = await start();
      const bus: Bus = createRedisBus(server.url);
      cleanup.push(server.close, () => bus.close());

      const logged = (connection: BusConnection) =>
        lines.some(
          (l) => l.event === 'bus_redis_error' && l.connection === connection && matches(l),
        );
      await until(
        () => (logged('publisher') && logged('subscriber')) || stderr.mock.calls.length > 0,
      );

      expect(stderr).not.toHaveBeenCalled();
      expect(logged('publisher') && logged('subscriber')).toBe(true);
      const logs = JSON.stringify(lines);
      expect(logs).not.toContain(SECRET);
      expect(logs).not.toContain(server.url);
      expect(logs).not.toContain('redis://');
    },
  );

  it('logs one line per connection for a burst of reconnect errors', async () => {
    const server = await served((socket) => socket.resetAndDestroy())();
    const lines: Record<string, unknown>[] = [];
    let errors = 0;
    const log = busRedisErrorLog('subscriber', (line) => lines.push(line));
    const redis: Redis = createBusRedis(server.url, (error) => {
      errors += 1;
      log(error);
    });
    cleanup.push(server.close, async () => redis.disconnect());

    await until(() => errors >= 4);
    expect(errors).toBeGreaterThanOrEqual(4);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ connection: 'subscriber', error_code: 'ECONNRESET' });
  });
});
