import { once } from 'node:events';
import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  foreignListeners,
  foreignServerMessage,
  listeningHosts,
  portListeners,
  processTree,
} from './e2e-guard.mjs';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
});

/** A throwaway TCP server on `host` (all interfaces if unset), on a free port. */
async function listen(host?: string, port = 0): Promise<number> {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.end();
  });
  servers.push(server);
  server.listen(port, ...(host ? [host] : []));
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const port = await listen();
  await new Promise((done) => servers.pop()?.close(done));
  return port;
}

/** Whether this machine has IPv6 loopback (CI runners might not). */
const hasIpv6 = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen(0, '::1', () => probe.close(() => resolve(true)));
});

describe('listeningHosts: is anything already on the port? (#167)', () => {
  it('finds nothing on a free port', async () => {
    expect(await listeningHosts(await freePort())).toEqual([]);
  });

  it('finds a server bound to 127.0.0.1 only', async () => {
    const port = await listen('127.0.0.1');
    expect(await listeningHosts(port)).toEqual(['127.0.0.1']);
  });

  it.runIf(hasIpv6)('finds a server bound to ::1 only', async () => {
    const port = await listen('::1');
    expect(await listeningHosts(port)).toEqual(['::1']);
  });

  it('finds a server on all interfaces', async () => {
    const port = await listen();
    expect(await listeningHosts(port)).toContain('127.0.0.1');
  });
});

/** A fake `lsof`/`ps`: canned output per command, `undefined` for a missing tool. */
function fakeTool(outputs: Record<string, string | undefined>) {
  return async (file: string, args: string[]) => {
    const key = `${file} ${args.join(' ')}`;
    if (!(key in outputs)) throw new Error(`unexpected command: ${key}`);
    return outputs[key];
  };
}

describe('portListeners: who listens on the port', () => {
  it('lists each listening PID once, with its command line', async () => {
    const tool = fakeTool({
      'lsof -nP -iTCP:21670 -sTCP:LISTEN -Fp': 'p101\nf20\np202\np101\n',
      'ps -o command= -p 101': 'node server.js\n',
      'ps -o command= -p 202': '',
    });
    expect(await portListeners(21670, tool)).toEqual([
      { pid: 101, command: 'node server.js' },
      { pid: 202, command: '(command unknown)' },
    ]);
  });

  it('is empty when lsof finds nothing, and undefined when lsof is missing', async () => {
    const empty = fakeTool({ 'lsof -nP -iTCP:21670 -sTCP:LISTEN -Fp': '' });
    expect(await portListeners(21670, empty)).toEqual([]);
    const missing = fakeTool({ 'lsof -nP -iTCP:21670 -sTCP:LISTEN -Fp': undefined });
    expect(await portListeners(21670, missing)).toBeUndefined();
  });

  it('finds this test process itself listening on a real port', async () => {
    const port = await listen('127.0.0.1');
    const listeners = await portListeners(port);
    expect(listeners?.map((l) => l.pid)).toContain(process.pid);
  });
});

describe('processTree', () => {
  it('holds the root and all its descendants, and nothing else', () => {
    const table = [
      '  1     0',
      ' 10     1',
      ' 11    10',
      ' 12    11',
      ' 20     1',
      'junk',
      '',
    ].join('\n');
    expect([...processTree(10, table)].sort()).toEqual([10, 11, 12]);
    expect([...processTree(12, table)]).toEqual([12]);
  });
});

describe('foreignListeners: listeners outside our own process tree', () => {
  const ps = ' 10  1\n 11 10\n 12 11\n 99  1\n';

  it('keeps only the PIDs the root did not start', async () => {
    const tool = fakeTool({
      'lsof -nP -iTCP:21671 -sTCP:LISTEN -Fp': 'p12\np99\n',
      'ps -o command= -p 12': 'tsx src/server.ts',
      'ps -o command= -p 99': 'node other.js',
      'ps -A -o pid=,ppid=': ps,
    });
    expect(await foreignListeners(21671, 10, tool)).toEqual([
      { pid: 99, command: 'node other.js' },
    ]);
  });

  it('is empty when every listener is ours', async () => {
    const tool = fakeTool({
      'lsof -nP -iTCP:21671 -sTCP:LISTEN -Fp': 'p12\n',
      'ps -o command= -p 12': 'tsx src/server.ts',
      'ps -A -o pid=,ppid=': ps,
    });
    expect(await foreignListeners(21671, 10, tool)).toEqual([]);
  });

  it('is undefined when lsof or ps is missing', async () => {
    const noPs = fakeTool({
      'lsof -nP -iTCP:21671 -sTCP:LISTEN -Fp': '',
      'ps -A -o pid=,ppid=': undefined,
    });
    expect(await foreignListeners(21671, 10, noPs)).toBeUndefined();
  });
});

describe('foreignServerMessage', () => {
  it('names the server, port, addresses, PID and command, and how to stop or avoid it', () => {
    const message = foreignServerMessage({
      name: 'web',
      port: 21670,
      hosts: ['127.0.0.1', '::1'],
      listeners: [{ pid: 4242, command: 'node vite preview --port 21670' }],
    });
    expect(message).toContain(
      'the web port 21670 is already in use (answering on 127.0.0.1 and ::1)',
    );
    expect(message).toContain("by a server this run didn't start");
    expect(message).toContain('pid 4242: node vite preview --port 21670');
    expect(message).toContain('Stop it: kill 4242');
    expect(message).toContain('E2E_WEB_PORT and E2E_API_PORT');
    expect(message).toContain('lsof -nP -iTCP:21670 -sTCP:LISTEN');
  });

  it('still says how to find the process when lsof could not tell', () => {
    const message = foreignServerMessage({ name: 'API', port: 21671, listeners: undefined });
    expect(message).toContain('the API port 21671 is already in use by a server');
    expect(message).toContain('pid unknown');
    expect(message).toContain('kill <pid>');
    expect(message).toContain('lsof -nP -iTCP:21671 -sTCP:LISTEN');
  });
});
