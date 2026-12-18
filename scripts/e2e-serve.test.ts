import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { listeningHosts, readyLine } from './e2e-guard.mjs';

const SERVE = fileURLToPath(new URL('./e2e-serve.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'nook-e2e-serve-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const servers: Server[] = [];
const guards: ChildProcess[] = [];
const sockets = new Map<Server, Set<Socket>>();
/** Closes a server now, hanging up on any connection still open. */
const close = (server: Server | undefined) =>
  new Promise((done) => {
    if (!server) return done(undefined);
    server.close(done);
    for (const socket of sockets.get(server) ?? []) socket.destroy();
  });
afterEach(async () => {
  for (const guard of guards.splice(0)) if (guard.exitCode === null) guard.kill('SIGKILL');
  await Promise.all(servers.splice(0).map(close));
});

/** A "foreign" server: one this test process holds, outside the guard's process tree. */
async function foreign(host?: string, port = 0): Promise<number> {
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    // The guard's probe hangs up at once.
    socket.on('error', () => {});
    socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
  });
  servers.push(server);
  sockets.set(server, open);
  server.listen(port, ...(host ? [host] : []));
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function freePort(): Promise<number> {
  const port = await foreign();
  await close(servers.pop());
  return port;
}

const hasIpv6 = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen(0, '::1', () => probe.close(() => resolve(true)));
});

/** A shell command that starts an HTTP server on `port` (all interfaces). */
const httpServer = (port: number, delay = 0) =>
  `${delay ? `sleep ${delay}; ` : ''}exec "${process.execPath}" -e ` +
  `"require('http').createServer((q, r) => r.end('ours')).listen(${port})"`;

/** Runs `scripts/e2e-serve.mjs` for a server on `port`, collecting its output. */
function serve(port: number, command: string) {
  const guard = spawn(process.execPath, [SERVE], {
    env: {
      ...process.env,
      E2E_SERVE_NAME: 'web',
      E2E_SERVE_PORT: String(port),
      E2E_SERVE_URL: `http://localhost:${port}`,
      E2E_SERVE_COMMAND: command,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  guards.push(guard);
  const output = { stdout: '', stderr: '' };
  guard.stdout.on('data', (chunk: Buffer) => (output.stdout += chunk.toString()));
  guard.stderr.on('data', (chunk: Buffer) => (output.stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) =>
    guard.once('exit', (code) => resolve(code)),
  );
  const printed = async (text: string) => {
    while (!output.stdout.includes(text)) {
      if (guard.exitCode !== null) throw new Error(`exited before ${text}: ${output.stderr}`);
      await new Promise((done) => setTimeout(done, 50));
    }
  };
  return { guard, output, exited, printed };
}

describe('e2e-serve: a local run only tests a server it started (#167)', () => {
  const held: [label: string, host: string | undefined][] = [
    ['127.0.0.1', '127.0.0.1'],
    ['all interfaces', undefined],
    ...(hasIpv6 ? [['::1', '::1'] as [string, string]] : []),
  ];
  it.each(held)(
    'refuses a port already held on %s, without starting its own server',
    async (_label, host) => {
      const port = await foreign(host);
      const marker = join(scratch, `started-${port}`);
      const run = serve(port, `touch '${marker}'`);

      expect(await run.exited).toBe(1);
      expect(run.output.stderr).toContain(`the web port ${port} is already in use`);
      expect(run.output.stderr).toContain(`pid ${process.pid}:`);
      expect(run.output.stderr).toContain(`kill ${process.pid}`);
      expect(run.output.stdout).not.toContain(readyLine('web'));
      expect(existsSync(marker)).toBe(false);
    },
  );

  it('refuses a server that takes the port after the check, and stops its own', async () => {
    const port = await freePort();
    const run = serve(port, httpServer(port, 1));
    await run.printed('starting on port');
    // Another process takes the port after the check. On macOS, ours can still bind all
    // interfaces beside it and `localhost` may reach either; on Linux, ours can't bind.
    await foreign('127.0.0.1', port);

    expect(await run.exited).not.toBe(0);
    expect(run.output.stdout).not.toContain(readyLine('web'));
    if (process.platform === 'darwin') {
      expect(run.output.stderr).toContain(`pid ${process.pid}:`);
    }
    // With the foreign server gone nothing answers: the guard stopped its own as well.
    await close(servers.pop());
    expect(await listeningHosts(port)).toEqual([]);
  });

  it('reports ready once its own server answers, and stops it when stopped', async () => {
    const port = await freePort();
    const run = serve(port, httpServer(port));
    await run.printed(readyLine('web'));
    expect(await listeningHosts(port)).not.toEqual([]);

    run.guard.kill('SIGTERM');
    await run.exited;
    expect(await listeningHosts(port)).toEqual([]);
  });

  it("exits with its server's exit code when the server exits early", async () => {
    const run = serve(await freePort(), 'exit 3');
    expect(await run.exited).toBe(3);
    expect(run.output.stdout).not.toContain(readyLine('web'));
  });
});

describe('pnpm test:e2e with a foreign server on its port (#167)', () => {
  it('stops before building or testing, with the guard error', async () => {
    const webPort = await freePort();
    const apiPort = await foreign();
    const outDir = join(tmpdir(), `nook-e2e-guard-test-${process.pid}`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      E2E_WEB_PORT: String(webPort),
      E2E_API_PORT: String(apiPort),
      E2E_OUT_DIR: outDir,
    };
    // A local run: in CI the guard is off and Playwright refuses on its own.
    delete env.CI;
    const run = spawn('pnpm', ['test:e2e', '--project', 'chromium'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    guards.push(run);
    let output = '';
    run.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    run.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const [code] = (await once(run, 'exit')) as [number | null];

    expect(code).not.toBe(0);
    expect(output).toContain(`the API port ${apiPort} is already in use`);
    expect(output).toContain(`kill ${process.pid}`);
    // The web server, started after the API, never built.
    expect(existsSync(outDir)).toBe(false);
    expect(output).not.toMatch(/\d+ passed/);
  }, 60_000);
});
