import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { redisProxy, type TcpProxy } from './tcp-proxy';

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
