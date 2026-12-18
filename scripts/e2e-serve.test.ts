import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { listeningHosts, portListeners, processTree, readyLine, runTool } from './e2e-guard.mjs';
import { stopChild } from './stop-child.mjs';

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
  // SIGTERM first, so a guard still running stops its own server too.
  await Promise.all(guards.splice(0).map((guard) => stopChild(guard, { timeoutMs: 8000 })));
  await Promise.all(servers.splice(0).map(close));
});

/** How a foreign holder answers: HTTP 200, HTTP 503, or not at all (raw TCP). */
type Holder = 'ok' | '503' | 'raw';
const REPLIES: Record<Holder, string | undefined> = {
  ok: 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n',
  '503': 'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n',
  raw: undefined,
};

/** A "foreign" server: one this test process holds, outside the guard's process tree. */
async function foreign(host?: string, port = 0, holder: Holder = 'ok'): Promise<number> {
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    // The guard's probe hangs up at once.
    socket.on('error', () => {});
    const reply = REPLIES[holder];
    if (reply) socket.end(reply);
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

/** A shell command that starts an HTTP server on `port`, on `host` or all interfaces. */
const httpServer = (port: number, { delay = 0, host = '' } = {}) =>
  `${delay ? `sleep ${delay}; ` : ''}exec "${process.execPath}" -e ` +
  `"require('http').createServer((q, r) => r.end('ours')).listen(${port}${host ? `, '${host}'` : ''})"`;

/** Runs `scripts/e2e-serve.mjs` for a server on `port`, collecting its output. */
function serve(port: number, command: string, url = `http://localhost:${port}`) {
  const guard = spawn(process.execPath, [SERVE], {
    env: {
      ...process.env,
      E2E_SERVE_NAME: 'web',
      E2E_SERVE_PORT: String(port),
      E2E_SERVE_URL: url,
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

/** A URL that answers 503 after `ms`, on a server closed after the test. */
async function slowHealth(ms: number): Promise<string> {
  const server = createHttpServer((_req, res) => {
    setTimeout(() => res.writeHead(503).end(), ms);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}/api/health`;
}

/**
 * Stops a detached child's whole process group as Ctrl-C would (SIGINT, on which
 * Playwright stops the servers it started), then SIGKILL if it is still alive.
 */
async function stopGroup(child: ChildProcess) {
  const group = child.pid;
  if (group === undefined) return;
  const signal = (sig: NodeJS.Signals | 0) => {
    try {
      process.kill(-group, sig);
      return true;
    } catch {
      return false;
    }
  };
  if (!signal('SIGINT')) return;
  for (let waited = 0; waited < 8000 && signal(0); waited += 100) {
    await new Promise((done) => setTimeout(done, 100));
  }
  signal('SIGKILL');
}

/** The guard's exit code, or 'running' if it hasn't exited after `ms`. */
function exitedWithin(run: { exited: Promise<number | null> }, ms: number) {
  return Promise.race([run.exited, new Promise((done) => setTimeout(() => done('running'), ms))]);
}

describe(
  'e2e-serve: a local run only tests a server it started (#167)',
  { timeout: 20_000 },
  () => {
    /** The guard's refusal: exit 1, the holder named, no ready line. */
    async function expectRefused(run: ReturnType<typeof serve>, port: number) {
      // Within a few seconds normally; the margin is for a loaded CI runner.
      expect(await exitedWithin(run, 8000)).toBe(1);
      expect(run.output.stderr).toContain(`the web port ${port} is already in use`);
      expect(run.output.stderr).toContain(`pid ${process.pid}:`);
      expect(run.output.stderr).toContain(`kill ${process.pid}`);
      expect(run.output.stdout).not.toContain(readyLine('web'));
    }

    const held: [label: string, host: string | undefined, holder: Holder][] = [
      ['127.0.0.1', '127.0.0.1', 'ok'],
      ['127.0.0.1', '127.0.0.1', '503'],
      ['127.0.0.1', '127.0.0.1', 'raw'],
      ['all interfaces', undefined, 'ok'],
      ...(hasIpv6 ? [['::1', '::1', 'ok'] as [string, string, Holder]] : []),
    ];
    it.each(held)(
      'refuses a port already held on %s (holder: %s), without starting its own server',
      async (_label, host, holder) => {
        const port = await foreign(host, 0, holder);
        const marker = join(scratch, `started-${port}`);
        const run = serve(port, `touch '${marker}'`);

        await expectRefused(run, port);
        expect(existsSync(marker)).toBe(false);
      },
    );

    it.each<Holder>(['ok', '503', 'raw'])(
      'refuses a holder (%s) that takes the port after the check, before its own server is up, and stops its own',
      async (holder) => {
        const port = await freePort();
        const run = serve(port, httpServer(port, { delay: 2 }));
        await run.printed('starting on port');
        await foreign('127.0.0.1', port, holder);

        await expectRefused(run, port);
        // With the holder gone nothing answers: the guard stopped its own as well.
        await close(servers.pop());
        expect(await listeningHosts(port)).toEqual([]);
      },
    );

    it.each<Holder>(['503', 'raw'])(
      'refuses a holder (%s) when its own server then crashes on bind, naming the holder',
      async (holder) => {
        const port = await freePort();
        // A health URL that takes 1.5 s to say 503: the guard's first poll is still waiting
        // on it when its server crashes, so the check after that poll comes after the crash.
        const health = await slowHealth(1500);
        const run = serve(port, httpServer(port, { delay: 0.3 }), health);
        await run.printed('starting on port');
        // All interfaces: ours can't bind beside it on any platform (EADDRINUSE).
        await foreign(undefined, port, holder);

        await expectRefused(run, port);
        expect(run.output.stderr).toContain('EADDRINUSE');
      },
    );

    it.runIf(hasIpv6)(
      'refuses a holder found beside its own server once that answers',
      async () => {
        const port = await freePort();
        // Ours on ::1 and the holder on 127.0.0.1 coexist on every platform.
        const run = serve(port, httpServer(port, { host: '::1' }));
        await run.printed('starting on port');
        await foreign('127.0.0.1', port, 'ok');

        await expectRefused(run, port);
        await close(servers.pop());
        expect(await listeningHosts(port)).toEqual([]);
      },
    );

    it('reports ready once its own server answers, and stops it when stopped', async () => {
      const port = await freePort();
      const run = serve(port, httpServer(port));
      await run.printed(readyLine('web'));
      expect(await listeningHosts(port)).not.toEqual([]);

      run.guard.kill('SIGTERM');
      expect(await exitedWithin(run, 8000)).not.toBe('running');
      expect(await listeningHosts(port)).toEqual([]);
    });

    /** A shell command that leaves `node` listening on `port` and exits 3 after `delay`. */
    const orphaning = (port: number, delay: number) =>
      `"${process.execPath}" -e "require('http').createServer((q, r) => r.end('ours'))` +
      `.listen(${port})" & sleep ${delay}; exit 3`;

    it('stops what its server left listening on its port when the server exits early, without calling it foreign', async () => {
      const port = await freePort();
      // The URL is on another, empty port, so the guard is still waiting when the shell
      // exits and leaves its `node` listening on the guarded port, now with no parent.
      const run = serve(port, orphaning(port, 1), `http://localhost:${await freePort()}`);
      await run.printed('starting on port');

      expect(await exitedWithin(run, 8000)).toBe(3);
      expect(run.output.stderr).not.toContain('already in use');
      expect(run.output.stdout).not.toContain(readyLine('web'));
      expect(await listeningHosts(port)).toEqual([]);
    });

    it('stops what its server left listening when the server exits after ready', async () => {
      const port = await freePort();
      const run = serve(port, orphaning(port, 2));
      await run.printed(readyLine('web'));

      expect(await exitedWithin(run, 8000)).toBe(3);
      expect(await listeningHosts(port)).toEqual([]);
    });

    it("exits with its server's exit code when the server exits early", async () => {
      const run = serve(await freePort(), 'exit 3');
      expect(await run.exited).toBe(3);
      expect(run.output.stdout).not.toContain(readyLine('web'));
    });
  },
);

describe('pnpm test:e2e with a foreign server on its port (#167)', () => {
  it('stops before building or testing, with the guard error', async () => {
    const webPort = await freePort();
    const apiPort = await foreign();
    const outDir = join(tmpdir(), `nook-e2e-guard-test-${process.pid}`);
    onTestFinished(() => {
      for (const dir of [outDir, `${outDir}-results`])
        rmSync(dir, { recursive: true, force: true });
    });
    // A local run against local servers, whatever the runner sets: in CI the guard is
    // off, `E2E_REUSE=1` turns it off, and a deployed target has no local servers.
    const unset = new Set(['CI', 'E2E_REUSE', 'E2E_BASE_URL', 'NOOK_SMOKE']);
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !unset.has(name))),
      E2E_WEB_PORT: String(webPort),
      E2E_API_PORT: String(apiPort),
      E2E_OUT_DIR: outDir,
    };
    const run = spawn('pnpm', ['test:e2e', '--project', 'chromium'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group, so cleanup reaches Playwright and any server it started.
      detached: true,
    });
    onTestFinished(async () => {
      // What this run started, before stopping it: Playwright puts each server in its
      // own process group, but it is still a descendant of `run` until its parent dies.
      const table = await runTool('ps', ['-A', '-o', 'pid=,ppid=']);
      const ours = run.pid && table ? processTree(run.pid, table) : new Set<number>();
      await stopGroup(run);
      // Playwright stopped during its server setup can leave such a server behind:
      // stop a listener on the run's ports only if it is one of those.
      for (const port of [webPort, apiPort]) {
        for (const { pid } of (await portListeners(port)) ?? []) {
          if (!ours.has(pid)) continue;
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
      }
    });
    let output = '';
    run.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    run.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    // It refuses within seconds; a run that started testing would take minutes.
    const code = await exitedWithin(
      { exited: once(run, 'exit').then(([c]) => c as number) },
      40_000,
    );

    expect(code).toBe(1);
    expect(output).toContain(`the API port ${apiPort} is already in use`);
    expect(output).toContain(`kill ${process.pid}`);
    // The web server, started after the API, never built.
    expect(existsSync(outDir)).toBe(false);
    expect(output).not.toMatch(/\d+ passed/);
  }, 60_000);
});
