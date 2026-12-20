import { spawn, type ChildProcess } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * A port nothing listens on, below the ephemeral ranges (49152 up on macOS, 32768 up on
 * Linux) where other processes' listeners on port 0 land: a busy machine leaves seconds
 * between this check and the guard's own, and one did take the port in between (#205).
 * Ports ending in 0 to 3 are left to the factory's e2e runs (.claude/agents/builder.md).
 */
async function freePort(): Promise<number> {
  for (;;) {
    const port = 20_000 + 10 * randomInt(1_200) + 5 + randomInt(5);
    const probe = createServer();
    const free = await new Promise<boolean>((resolve) => {
      probe.once('error', () => resolve(false));
      probe.listen(port, () => resolve(true));
    });
    if (free) {
      await new Promise((done) => probe.close(done));
      return port;
    }
  }
}

const hasIpv6 = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen(0, '::1', () => probe.close(() => resolve(true)));
});

/**
 * A file the test creates to let a server command go on: what a fixed delay did before,
 * without racing the test on a busy machine (#193, #205).
 */
function gate() {
  const file = join(scratch, `gate-${randomUUID()}`);
  return {
    file,
    /** A shell loop that returns once the gate is open. */
    shell: `while [ ! -e '${file}' ]; do sleep 0.05; done`,
    open: () => writeFileSync(file, ''),
  };
}

/** JavaScript that runs `then` once `file` exists. */
const afterFile = (file: string, then: string) =>
  `const t = setInterval(() => { if (require('fs').existsSync('${file}')) { clearInterval(t); ${then} } }, 10)`;

/**
 * A shell command that starts an HTTP server on `port`, on `host` or all interfaces:
 * once `after` is open, if given. With `answerAfter`, it listens at once but holds every
 * reply until that gate is open.
 */
const httpServer = (
  port: number,
  {
    after,
    answerAfter,
    host = '',
  }: { after?: ReturnType<typeof gate>; answerAfter?: ReturnType<typeof gate>; host?: string } = {},
) => {
  const reply = answerAfter ? afterFile(answerAfter.file, "r.end('ours');") : "r.end('ours')";
  return (
    `${after ? `${after.shell}; ` : ''}exec "${process.execPath}" -e ` +
    `"require('http').createServer((q, r) => { ${reply} }).listen(${port}${host ? `, '${host}'` : ''})"`
  );
};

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

/**
 * A health URL that answers 503 and counts the requests it gets (each one a poll of the
 * guard, which checks the port's listeners after every poll). With `hold`, its replies
 * wait until `release()`: the status line goes out at once and a header line every
 * 0.5 s, so the guard's 2 s request timeout never fires and its poll stays in flight.
 * Closed after the test.
 */
async function health({ hold = false } = {}) {
  let requests = 0;
  let released = !hold;
  const waiting = new Set<() => void>();
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    requests += 1;
    const finish = () => socket.end('Content-Length: 0\r\n\r\n');
    socket.write('HTTP/1.1 503 Service Unavailable\r\n');
    if (released) return finish();
    const timer = setInterval(() => socket.write('X-Held: 1\r\n'), 500);
    const done = () => {
      clearInterval(timer);
      finish();
    };
    waiting.add(done);
    socket.once('close', () => {
      clearInterval(timer);
      waiting.delete(done);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((done) => server.close(done));
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${address.port}/api/health`,
    requests: () => requests,
    /** How many polls wait for their reply. */
    held: () => waiting.size,
    /** Answers the polls held so far, and every later one at once. */
    release() {
      released = true;
      for (const done of waiting) done();
      waiting.clear();
    },
  };
}

/** Waits until `condition` holds, polling. */
async function until(condition: () => boolean | Promise<boolean>) {
  while (!(await condition())) await new Promise((done) => setTimeout(done, 20));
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

/**
 * How long the guard may take to exit once it should. It runs `lsof` and `ps` several
 * times and gives its server up to 5 s to stop: a few seconds normally, and more on a
 * loaded CI runner or a machine shared with other test runs (#205).
 */
const EXIT_WITHIN_MS = 20_000;

describe(
  'e2e-serve: a local run only tests a server it started (#167)',
  { timeout: EXIT_WITHIN_MS + 20_000 },
  () => {
    /** The guard's refusal: exit 1, the holder named, no ready line. */
    async function expectRefused(run: ReturnType<typeof serve>, port: number) {
      expect(await exitedWithin(run, EXIT_WITHIN_MS)).toBe(1);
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
        const start = gate();
        const run = serve(port, httpServer(port, { after: start }));
        await run.printed('starting on port');
        await foreign('127.0.0.1', port, holder);
        start.open();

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
        // Polls held until the crash: the check after the poll in flight comes after it.
        const polls = await health({ hold: true });
        const bind = gate();
        // Ours boots, says so, and binds once the gate opens.
        const ours =
          `exec "${process.execPath}" -e "console.log('booted'); ` +
          afterFile(bind.file, `require('http').createServer().listen(${port});`) +
          '"';
        const run = serve(port, ours, polls.url);
        await run.printed('booted');
        await until(() => polls.held() > 0);
        // All interfaces: ours can't bind beside it on any platform (EADDRINUSE).
        await foreign(undefined, port, holder);
        bind.open();
        await until(() => run.output.stderr.includes('EADDRINUSE'));
        polls.release();

        await expectRefused(run, port);
      },
    );

    it.runIf(hasIpv6)(
      'refuses a holder found beside its own server once that answers',
      async () => {
        const port = await freePort();
        // Ours on ::1 and the holder on 127.0.0.1 coexist on every platform. Ours holds
        // its replies until the holder is there, so it can't be called ready before.
        const answer = gate();
        const run = serve(port, httpServer(port, { host: '::1', answerAfter: answer }));
        await run.printed('starting on port');
        await until(async () => (await listeningHosts(port, { hosts: ['::1'] })).length > 0);
        await foreign('127.0.0.1', port, 'ok');
        answer.open();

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
      expect(await exitedWithin(run, EXIT_WITHIN_MS)).not.toBe('running');
      expect(await listeningHosts(port)).toEqual([]);
    });

    /** A shell command that leaves `node` listening on `port` and exits 3 once `exit` opens. */
    const orphaning = (port: number, exit: ReturnType<typeof gate>) =>
      `"${process.execPath}" -e "require('http').createServer((q, r) => r.end('ours'))` +
      `.listen(${port})" & ${exit.shell}; exit 3`;

    it('stops what its server left listening on its port when the server exits early, without calling it foreign', async () => {
      const port = await freePort();
      // The URL never says ready, so the guard is still waiting when the shell exits and
      // leaves its `node` listening on the guarded port, now with no parent.
      const polls = await health();
      const exit = gate();
      const run = serve(port, orphaning(port, exit), polls.url);
      await run.printed('starting on port');
      // Once its `node` listens, two more polls: the check after the first of them has
      // seen it in the guard's tree. Only then does the shell exit.
      await until(async () => (await listeningHosts(port)).length > 0);
      const seen = polls.requests();
      await until(() => polls.requests() >= seen + 2);
      exit.open();

      expect(await exitedWithin(run, EXIT_WITHIN_MS)).toBe(3);
      expect(run.output.stderr).not.toContain('already in use');
      expect(run.output.stdout).not.toContain(readyLine('web'));
      expect(await listeningHosts(port)).toEqual([]);
    });

    it('stops what its server left listening when the server exits after ready', async () => {
      const port = await freePort();
      const exit = gate();
      const run = serve(port, orphaning(port, exit));
      await run.printed(readyLine('web'));
      exit.open();

      expect(await exitedWithin(run, EXIT_WITHIN_MS)).toBe(3);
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
