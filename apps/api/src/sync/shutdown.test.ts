import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore } from '../test/memory-store';
import { sharedSlots } from '../test/socket-slots';
import { connect, settle } from '../test/ws';
import { createMemoryBus } from './bus';
import { createSyncGateway } from './gateway';
import { attachSyncGateway } from './server';
import { shutdownOnce, shutdownOnSignals } from './shutdown';

/** A stand-in for `process`: signals are emitted by hand and `kill` is recorded. */
function fakeProcess() {
  const proc = Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn(() => true) });
  return { proc, signalProcess: proc as unknown as NodeJS.Process };
}

describe('gateway shutdown', () => {
  let servers: Server[] = [];

  afterEach(async () => {
    for (const server of servers) server.closeAllConnections();
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    servers = [];
  });

  async function listening(server: Server) {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('gives back the socket slots on SIGTERM though sockets are open, and only once', async () => {
    const slots = sharedSlots(16);
    const store = new MemoryStore();
    store.addBoard('room');
    const gateway = createSyncGateway({
      bus: createMemoryBus(),
      store,
      socketSlots: slots,
      log: () => undefined,
    });
    let closes = 0;
    const counted = { close: () => ((closes += 1), gateway.close()) };
    const server = createServer();
    attachSyncGateway(server, gateway);
    const url = `${await listening(server)}/api/sync/room`;
    for (let i = 0; i < 3; i++) await connect(url);
    expect(slots.held('127.0.0.1')).toBe(3);

    const { proc, signalProcess } = fakeProcess();
    const shutdown = shutdownOnce(server, counted);
    server.on('close', () => void shutdown());
    shutdownOnSignals(shutdown, ['SIGTERM', 'SIGINT'], { proc: signalProcess });
    proc.emit('SIGTERM', 'SIGTERM');
    proc.emit('SIGINT', 'SIGINT');
    await vi.waitFor(() => expect(proc.kill).toHaveBeenCalled());
    await settle();

    expect(slots.held('127.0.0.1')).toBe(0);
    expect(server.listening).toBe(false);
    expect(closes).toBe(1);
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith(4242, 'SIGTERM');
    expect(proc.listenerCount('SIGTERM') + proc.listenerCount('SIGINT')).toBe(0);
  });

  it('goes down after the timeout when the gateway does not close in time', async () => {
    const server = createServer();
    await listening(server);
    const { proc, signalProcess } = fakeProcess();
    const stuck = { close: () => new Promise<void>(() => undefined) };

    shutdownOnSignals(shutdownOnce(server, stuck), ['SIGTERM'], {
      proc: signalProcess,
      timeoutMs: 50,
    });
    proc.emit('SIGTERM', 'SIGTERM');
    await vi.waitFor(() => expect(proc.kill).toHaveBeenCalledWith(4242, 'SIGTERM'));
  });

  it('leaves the signal to another handler, such as a host runtime', async () => {
    const server = createServer();
    await listening(server);
    const { proc, signalProcess } = fakeProcess();
    const gateway = { close: vi.fn(async () => undefined) };
    proc.on('SIGTERM', () => undefined);

    shutdownOnSignals(shutdownOnce(server, gateway), ['SIGTERM'], { proc: signalProcess });
    proc.emit('SIGTERM', 'SIGTERM');
    await vi.waitFor(() => expect(server.listening).toBe(false));
    await settle();
    expect(gateway.close).toHaveBeenCalledTimes(1);
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it('removes its handlers when asked', () => {
    const { proc, signalProcess } = fakeProcess();
    const remove = shutdownOnSignals(async () => undefined, ['SIGTERM'], { proc: signalProcess });
    expect(proc.listenerCount('SIGTERM')).toBe(1);
    remove();
    expect(proc.listenerCount('SIGTERM')).toBe(0);
  });
});
