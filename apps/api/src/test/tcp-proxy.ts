import net from 'node:net';

export interface TcpProxy {
  /**
   * `redis://` URL of the proxy, on the same port across stops and starts. The port stays
   * reserved until `close()`, so no other `listen(0)` can take it while stopped (#210).
   */
  readonly url: string;
  /** Drops every connection and refuses new ones, like the server going down. */
  stop(): Promise<void>;
  /**
   * Accepts connections again on the same port. With `closeAtOnce`, it closes each one
   * as soon as it is accepted, like a load balancer whose server is down (#137).
   */
  start(options?: { closeAtOnce?: boolean }): Promise<void>;
  /**
   * A silent partition (#128): every connection, and every one opened from now on,
   * stays open but carries no bytes either way. What is sent meanwhile waits, as TCP
   * retransmits it, and arrives once the proxy thaws.
   */
  freeze(): void;
  /**
   * Bytes flow again. With `halfOpen`, connections that were frozen stay frozen for
   * good, like ones whose peer or NAT entry is gone, and only new ones carry traffic.
   */
  thaw(options?: { halfOpen?: boolean }): void;
  /** Stops the proxy and releases its port. */
  close(): Promise<void>;
  /**
   * Every command the proxy has passed on to Redis, as `[name, ...args]`: per connection
   * in the order sent, the connections in the order they were opened. Bytes a frozen
   * connection holds, or a stop drops, never count. Unlike MONITOR on the Redis side, this
   * is up to date as soon as a reply to a later command on the connection has come back,
   * however busy the machine and Redis are (#205).
   */
  commands(): string[][];
}

/**
 * The commands in a client's RESP stream: arrays of bulk strings, as clients send them.
 * An unfinished command at the end, and anything after bytes that aren't one, are left out.
 */
export function respCommands(stream: Buffer): string[][] {
  const commands: string[][] = [];
  let at = 0;
  /** The number on the line at `at` after its `prefix` (`*` or `$`), or null. */
  const header = (prefix: string): number | null => {
    const end = stream.indexOf('\r\n', at);
    if (end < 0 || stream.toString('latin1', at, at + 1) !== prefix) return null;
    const text = stream.toString('latin1', at + 1, end);
    if (!/^\d+$/.test(text)) return null;
    at = end + 2;
    return Number(text);
  };
  for (;;) {
    const count = header('*');
    if (count === null) return commands;
    const args: string[] = [];
    for (let i = 0; i < count; i++) {
      const length = header('$');
      if (length === null || stream.toString('latin1', at + length, at + length + 2) !== '\r\n') {
        return commands;
      }
      args.push(stream.toString('utf8', at, at + length));
      at += length + 2;
    }
    commands.push(args);
  }
}

/**
 * Holds a loopback port for as long as the proxy lives, without listening on it (#210).
 * A socket bound to the port and connected to a private anchor keeps it in use, so the
 * kernel hands it to no other `listen(0)`, while connections to it are still refused
 * whenever no server listens there. Both sockets set SO_REUSEADDR (libuv does for every
 * TCP bind), so the proxy's own server can listen on the port alongside it.
 */
async function reservePort(): Promise<{ port: number; release(): Promise<void> }> {
  const accepted = new Set<net.Socket>();
  const anchor = net.createServer((socket) => {
    accepted.add(socket);
    socket.on('error', () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    anchor.once('error', reject);
    anchor.listen(0, '127.0.0.1', () => resolve());
  });
  const { port: anchorPort } = anchor.address() as net.AddressInfo;
  const holder = net.connect({
    host: '127.0.0.1',
    port: anchorPort,
    localAddress: '127.0.0.1',
    localPort: 0,
  });
  holder.on('error', () => holder.destroy());
  async function release() {
    holder.destroy();
    for (const socket of accepted) socket.destroy();
    await new Promise<void>((resolve) => anchor.close(() => resolve()));
  }
  try {
    await new Promise<void>((resolve, reject) => {
      holder.once('close', () => reject(new Error('could not reserve a port for the proxy')));
      holder.once('connect', () => resolve());
    });
  } catch (error) {
    await release();
    throw error;
  }
  return { port: holder.localPort ?? 0, release };
}

/**
 * A TCP proxy in front of a local Redis that tests can stop and restart, or freeze, to
 * take Redis away from some clients (the gateways) while others (the test) keep it.
 */
export async function redisProxy(targetUrl: string): Promise<TcpProxy> {
  const target = new URL(targetUrl);
  const sockets = new Set<net.Socket>();
  /** Sockets that never carry bytes again (`thaw({ halfOpen: true })`). */
  const stranded = new WeakSet<net.Socket>();
  const reserved = await reservePort();
  const { port } = reserved;
  let server: net.Server | null = null;
  let frozen = false;
  /** Per connection, the chunks its client sent that the proxy passed on. */
  const forwarded: Buffer[][] = [];

  function track(socket: net.Socket) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    // Paused sockets read nothing, so their peers' bytes wait in the kernel buffers.
    if (frozen) socket.pause();
  }

  /** Forwards both ways; `pause` and `resume` on either socket hold and release its bytes. */
  function link(a: net.Socket, b: net.Socket) {
    a.on('data', (chunk) => b.write(chunk));
    b.on('data', (chunk) => a.write(chunk));
    a.on('close', () => b.destroy());
    b.on('close', () => a.destroy());
  }

  async function start({ closeAtOnce = false }: { closeAtOnce?: boolean } = {}) {
    const s = net.createServer((client) => {
      if (closeAtOnce) {
        client.destroy();
        return;
      }
      const upstream = net.connect(Number(target.port || 6379), target.hostname);
      const chunks: Buffer[] = [];
      forwarded.push(chunks);
      client.on('data', (chunk: Buffer) => chunks.push(chunk));
      link(client, upstream);
      track(client);
      track(upstream);
    });
    await new Promise<void>((resolve, reject) => {
      s.once('error', reject);
      s.listen(port, '127.0.0.1', () => resolve());
    });
    server = s;
  }

  async function stop() {
    const s = server;
    server = null;
    for (const socket of sockets) socket.destroy();
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  function freeze() {
    frozen = true;
    for (const socket of sockets) socket.pause();
  }

  function thaw({ halfOpen = false }: { halfOpen?: boolean } = {}) {
    frozen = false;
    for (const socket of sockets) {
      if (halfOpen) stranded.add(socket);
      if (!stranded.has(socket)) socket.resume();
    }
  }

  async function close() {
    await stop();
    await reserved.release();
  }

  try {
    await start();
  } catch (error) {
    await reserved.release();
    throw error;
  }
  const auth = target.username || target.password ? `${target.username}:${target.password}@` : '';
  return {
    url: `redis://${auth}127.0.0.1:${port}`,
    stop,
    start,
    freeze,
    thaw,
    close,
    commands: () => forwarded.flatMap((chunks) => respCommands(Buffer.concat(chunks))),
  };
}
