import { execFile } from 'node:child_process';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisProxy, respCommands, type TcpProxy } from './tcp-proxy';

/** A client of the proxy that records everything it receives. */
async function client(proxy: TcpProxy) {
  const { port } = new URL(proxy.url);
  const socket = net.connect(Number(port), '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));
  let received = '';
  socket.on('data', (chunk: Buffer) => (received += chunk.toString()));
  return {
    socket,
    /** What arrived within `ms` of sending `text`. */
    async echo(text: string, ms = 100) {
      received = '';
      socket.write(text);
      await sleep(ms);
      return received;
    },
    get received() {
      return received;
    },
  };
}

/**
 * The local addresses of this process's TCP sockets, as `host:port`, from the OS socket
 * table: what the kernel holds, which no listener's events show.
 */
async function localAddresses(): Promise<string[]> {
  const { stdout } = await promisify(execFile)('lsof', [
    '-nP',
    '-a',
    '-p',
    String(process.pid),
    '-iTCP',
    '-Fn',
  ]);
  return stdout
    .split('\n')
    .filter((line) => line.startsWith('n'))
    .map((line) => line.slice(1).split('->')[0] ?? '');
}

/** How a fresh connection to `port` goes: `connect`, or the error code. */
function connectOutcome(port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve('connect');
    });
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
  });
}

const listenOnAnyPort = (server: net.Server) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });

describe('redisProxy port while stopped (#210)', () => {
  let echo: net.Server;

  beforeEach(async () => {
    echo = net.createServer((socket) => socket.pipe(socket));
    await listenOnAnyPort(echo);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise((resolve) => echo.close(resolve));
  });

  const echoUrl = () => `redis://127.0.0.1:${(echo.address() as net.AddressInfo).port}`;

  it('keeps the port bound while stopped: refused, out of every listen(0), and its own again on start', async () => {
    const proxy = await redisProxy(echoUrl());
    const port = Number(new URL(proxy.url).port);
    const competitors: net.Server[] = [];
    try {
      await proxy.stop();
      // The kernel gives listen(0) only ports no socket is bound to.
      expect(await localAddresses()).toContain(`127.0.0.1:${port}`);
      expect(await connectOutcome(port)).toBe('ECONNREFUSED');
      for (let i = 0; i < 1000; i++) {
        const competitor = net.createServer((socket) => socket.end('wrong server'));
        competitors.push(competitor);
        expect(await listenOnAnyPort(competitor)).not.toBe(port);
      }
      expect(await connectOutcome(port)).toBe('ECONNREFUSED');

      await proxy.start();
      const c = await client(proxy);
      try {
        expect(await c.echo('a')).toBe('a');
      } finally {
        c.socket.destroy();
      }
    } finally {
      await Promise.all(competitors.map((s) => new Promise((resolve) => s.close(resolve))));
      await proxy.close();
    }
  }, 30_000);

  it('releases the port on close()', async () => {
    const proxy = await redisProxy(echoUrl());
    const port = Number(new URL(proxy.url).port);
    await proxy.close();
    expect(await localAddresses()).not.toContain(`127.0.0.1:${port}`);
    expect(await connectOutcome(port)).toBe('ECONNREFUSED');
  });

  /** Records every server and connection the proxy opens, failing what `fail` names. */
  function recordSockets(fail: { holder?: boolean; proxyListen?: boolean }) {
    const createServer = net.createServer;
    const connect = net.connect;
    const servers: net.Server[] = [];
    const holders: net.Socket[] = [];
    vi.spyOn(net, 'createServer').mockImplementation(((
      ...args: Parameters<typeof createServer>
    ) => {
      const server = createServer(...args);
      servers.push(server);
      // The first server is the reservation's anchor, the second the proxy's own.
      if (fail.proxyListen && servers.length === 2) {
        server.listen = (() => {
          process.nextTick(() => server.emit('error', new Error('port taken')));
          return server;
        }) as typeof server.listen;
      }
      return server;
    }) as typeof net.createServer);
    vi.spyOn(net, 'connect').mockImplementation(((options: net.TcpNetConnectOpts) => {
      // Port 1 has no listener: the holder's connection is refused.
      const holder = connect(fail.holder ? { ...options, port: 1 } : options);
      holders.push(holder);
      return holder;
    }) as typeof net.connect);
    return { servers, holders };
  }

  it('rejects, and closes what it opened, when the port cannot be reserved', async () => {
    const { servers, holders } = recordSockets({ holder: true });
    await expect(redisProxy(echoUrl())).rejects.toThrow('could not reserve a port');
    expect(servers.map((s) => s.listening)).toEqual([false]);
    expect(holders.map((h) => h.destroyed)).toEqual([true]);
  });

  it('rejects, and releases the port, when the first start fails', async () => {
    const { servers, holders } = recordSockets({ proxyListen: true });
    await expect(redisProxy(echoUrl())).rejects.toThrow('port taken');
    expect(servers[0]?.listening).toBe(false);
    expect(holders.map((h) => h.destroyed)).toEqual([true]);
  });
});

describe('redisProxy freeze (#128)', () => {
  let echo: net.Server;
  let proxy: TcpProxy;
  const sockets: net.Socket[] = [];

  beforeEach(async () => {
    echo = net.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    const { port } = echo.address() as net.AddressInfo;
    proxy = await redisProxy(`redis://127.0.0.1:${port}`);
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    await proxy.close();
    await new Promise((resolve) => echo.close(resolve));
  });

  async function connected() {
    const c = await client(proxy);
    sockets.push(c.socket);
    return c;
  }

  it('holds bytes both ways on open and new connections, and delivers them on thaw', async () => {
    const before = await connected();
    expect(await before.echo('a')).toBe('a');

    proxy.freeze();
    const during = await connected();
    expect(await before.echo('b')).toBe('');
    expect(await during.echo('c')).toBe('');
    expect(before.socket.destroyed).toBe(false);

    proxy.thaw();
    await sleep(100);
    expect(before.received).toBe('b');
    expect(during.received).toBe('c');
  });

  it('keeps frozen connections silent after a half-open thaw, while new ones carry traffic', async () => {
    const before = await connected();
    proxy.freeze();
    expect(await before.echo('x')).toBe('');

    proxy.thaw({ halfOpen: true });
    expect(await before.echo('y', 200)).toBe('');
    const after = await connected();
    expect(await after.echo('z')).toBe('z');
  });

  it('accepts and closes every connection with closeAtOnce, and carries them again after a restart (#137)', async () => {
    await proxy.stop();
    await proxy.start({ closeAtOnce: true });
    const { port } = new URL(proxy.url);
    const socket = net.connect(Number(port), '127.0.0.1');
    const events: string[] = [];
    socket.on('connect', () => events.push('connect'));
    socket.on('error', () => undefined);
    socket.on('close', () => events.push('close'));
    await sleep(200);
    expect(events).toEqual(['connect', 'close']);

    await proxy.stop();
    await proxy.start();
    expect(await (await connected()).echo('a')).toBe('a');
  });
});

/** A command as a client sends it: a RESP array of bulk strings. */
const resp = (args: string[]) =>
  Buffer.concat([
    Buffer.from(`*${args.length}\r\n`),
    ...args.map((arg) => {
      const bytes = Buffer.from(arg);
      return Buffer.concat([Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from('\r\n')]);
    }),
  ]);

/** Mulberry32: a seeded generator. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Characters that look like RESP framing, whitespace, and non-ASCII. */
const ALPHABET = ['a', 'Z', '0', '9', '*', '$', '\r', '\n', '\r\n', ' ', ':', '-', 'ü', '板', '🙂'];

describe('respCommands (#205)', () => {
  it.each(Array.from({ length: 200 }, (_, seed) => seed))(
    'seed %i: reads back 1–4 commands of 1–4 arguments, and only the whole ones at every cut',
    (seed) => {
      const rand = random(seed + 1);
      const pick = (n: number) => Math.floor(rand() * n);
      const commands = Array.from({ length: 1 + pick(4) }, () =>
        Array.from({ length: 1 + pick(4) }, () =>
          Array.from({ length: pick(12) }, () => ALPHABET[pick(ALPHABET.length)]).join(''),
        ),
      );
      const encoded = commands.map(resp);
      const stream = Buffer.concat(encoded);

      expect(respCommands(stream)).toEqual(commands);
      let whole = 0;
      let end = encoded[0]?.length ?? 0;
      for (let cut = 0; cut <= stream.length; cut++) {
        while (whole < commands.length && cut >= end) {
          whole += 1;
          end += encoded[whole]?.length ?? 0;
        }
        expect(respCommands(stream.subarray(0, cut))).toEqual(commands.slice(0, whole));
      }
    },
  );

  it.each([
    ['nothing', '', []],
    ['an inline command', 'PING\r\n', []],
    ['an array of an integer', '*1\r\n:1\r\n', []],
    ['a count that is not a number', '*x\r\n$1\r\na\r\n', []],
    ['a null array', '*-1\r\n', []],
    ['a bulk string outside an array', '$4\r\nPING\r\n', []],
    ['a length that is not a number', '*1\r\n$-1\r\n', []],
    ['a length one short', '*1\r\n$3\r\nPING\r\n', []],
    ['a length one over', '*1\r\n$5\r\nPING\r\n', []],
    ['a payload with no line end', '*1\r\n$4\r\nPINGxx', []],
    ['an empty array', '*0\r\n', [[]]],
    ['an empty argument', '*2\r\n$4\r\nECHO\r\n$0\r\n\r\n', [['ECHO', '']]],
    ['a command, then garbage', '*1\r\n$4\r\nPING\r\nPING\r\n*1\r\n$4\r\nPING\r\n', [['PING']]],
    ['LF line ends', '*1\n$4\nPING\n', []],
  ])('reads %s as %j', (_name, text, expected) => {
    expect(respCommands(Buffer.from(text))).toEqual(expected);
  });
});

describe('redisProxy commands (#205)', () => {
  let echo: net.Server;
  let proxy: TcpProxy;
  const sockets: net.Socket[] = [];

  beforeEach(async () => {
    // Answers in lower case, so what Redis sends back never reads as what the client sent.
    echo = net.createServer((socket) =>
      socket.on('data', (chunk: Buffer) => socket.write(chunk.toString('latin1').toLowerCase())),
    );
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    const { port } = echo.address() as net.AddressInfo;
    proxy = await redisProxy(`redis://127.0.0.1:${port}`);
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    await proxy.close();
    await new Promise((resolve) => echo.close(resolve));
  });

  async function connected() {
    const c = await client(proxy);
    sockets.push(c.socket);
    return c;
  }

  /** Sends `bytes` and waits until all of it came back: the proxy has passed it on. */
  async function sent(c: Awaited<ReturnType<typeof client>>, bytes: Buffer) {
    const before = c.received.length;
    c.socket.write(bytes);
    await vi.waitFor(() => expect(c.received.length).toBe(before + bytes.toString().length), {
      timeout: 10_000,
    });
  }

  it('lists what each connection sent, split over chunks, and leaves out what a freeze held and a stop dropped', async () => {
    const a = await connected();
    const b = await connected();
    const first = resp(['SUBSCRIBE', 'board:1']);
    await sent(a, first.subarray(0, 5));
    await sent(b, resp(['PING']));
    await sent(a, first.subarray(5));
    expect(proxy.commands()).toEqual([['SUBSCRIBE', 'board:1'], ['PING']]);

    proxy.freeze();
    a.socket.write(resp(['SUBSCRIBE', 'board:2']));
    await sleep(100);
    await proxy.stop();
    expect(proxy.commands()).toEqual([['SUBSCRIBE', 'board:1'], ['PING']]);

    proxy.thaw();
    await proxy.start();
    await sent(await connected(), resp(['SUBSCRIBE', 'board:3']));
    expect(proxy.commands()).toEqual([
      ['SUBSCRIBE', 'board:1'],
      ['PING'],
      ['SUBSCRIBE', 'board:3'],
    ]);
  });
});
