import net from 'node:net';

/** Type bytes of the messages a Postgres server sends (protocol 3.0). */
const SERVER_TYPES = new Set('123ACDEGHIKNRSTVWZcdnstv');

/**
 * Counts the messages in a Postgres server's stream to one client, by type byte. Every
 * server message is a type byte and a 4-byte length that counts itself (the protocol's
 * framing). Each `Z` (ReadyForQuery) ends one exchange the client waits for: neither
 * node-postgres nor the Neon driver sends a query before the previous one's `Z`, so the
 * `Z`s are the round trips. Each `C` (CommandComplete) is one statement run.
 *
 * Fed chunks as they arrive, split anywhere; `feed` never throws, so a proxy's data handler
 * can call it. After a frame that can't be a server message (a type byte no server sends,
 * or a length under 4), `count` throws. A stream read out of step that still frames (an
 * SSL reply's lone byte before the messages) stops at a length too large to arrive, so the
 * counts stop: a count is never made from a stream read out of step.
 */
export class ServerMessageCounter {
  private pending = Buffer.alloc(0);
  private readonly counts = new Map<string, number>();
  private broken: Error | null = null;

  feed(chunk: Buffer): void {
    if (this.broken) return;
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.pending.length >= 5) {
      const length = this.pending.readInt32BE(1);
      const type = String.fromCharCode(this.pending[0] as number);
      if (!SERVER_TYPES.has(type) || length < 4) {
        this.broken = new Error(`not a Postgres server message: type ${type}, length ${length}`);
        return;
      }
      if (this.pending.length < 1 + length) return;
      this.counts.set(type, (this.counts.get(type) ?? 0) + 1);
      this.pending = this.pending.subarray(1 + length);
    }
  }

  /** Messages of `type` seen so far (`Z` round trips, `C` statements). */
  count(type: string): number {
    if (this.broken) throw this.broken;
    return this.counts.get(type) ?? 0;
  }

  /**
   * Whether every byte so far was read as whole messages. Once the client has its reply,
   * the stream is in step; a stream out of step (stalled or broken) never is again, so a
   * count of 0 can't pass for "no round trip".
   */
  inStep(): boolean {
    return !this.broken && this.pending.length === 0;
  }
}

export interface CountingPgProxy {
  /** The database URL, through the proxy (still localhost, so node-postgres). */
  readonly url: string;
  /** Messages of `type` the server sent so far, over every connection. */
  count(type: string): number;
  /** Whether every connection's stream so far was read as whole messages. */
  inStep(): boolean;
  /** Connections the proxy has accepted. */
  connections(): number;
  close(): Promise<void>;
}

/** A TCP proxy in front of a local Postgres that counts what the server sends back. */
export async function countingPgProxy(databaseUrl: string): Promise<CountingPgProxy> {
  const target = new URL(databaseUrl);
  const counters: ServerMessageCounter[] = [];
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };
  const server = net.createServer((client) => {
    const counter = new ServerMessageCounter();
    counters.push(counter);
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    client.on('data', (chunk) => upstream.write(chunk));
    upstream.on('data', (chunk: Buffer) => {
      counter.feed(chunk);
      client.write(chunk);
    });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    track(client);
    track(upstream);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const url = new URL(databaseUrl);
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as net.AddressInfo).port);
  return {
    url: url.toString(),
    count: (type) => counters.reduce((sum, c) => sum + c.count(type), 0),
    inStep: () => counters.every((c) => c.inStep()),
    connections: () => counters.length,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
