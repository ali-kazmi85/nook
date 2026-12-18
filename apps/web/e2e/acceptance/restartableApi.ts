import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { BrowserContext } from '@playwright/test';
import { stopChild } from '../../../../scripts/stop-child.mjs';
import { localUrl } from '../localUrl';

/**
 * A second API server that a test can restart (AC-09), with browser contexts whose
 * board sockets go to it instead of the suite's own API. It runs like the suite's
 * (`playwright.config.ts`): the server directly, never `pnpm start`, with only a local
 * database and Redis. Stopped with SIGTERM, as a host restarts an instance, so it
 * closes its sockets and gives back its socket slots; SIGKILL if it hasn't exited after
 * `STOP_MS`, and also if the test worker exits while it still runs.
 */

const apiDir = fileURLToPath(new URL('../../../api', import.meta.url));
const STARTUP_MS = 30_000;
const STOP_MS = 10_000;

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

export class RestartableApi {
  private process: ChildProcess | undefined;
  private output = '';

  private constructor(readonly port: number) {}

  static async start(): Promise<RestartableApi> {
    const api = new RestartableApi(await freePort());
    await api.start();
    return api;
  }

  get running(): boolean {
    return this.process !== undefined;
  }

  /** Starts the server and resolves once its health check answers. */
  async start(): Promise<void> {
    if (this.process) throw new Error('already running');
    this.output = '';
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: apiDir,
      env: {
        ...process.env,
        API_PORT: String(this.port),
        DATABASE_URL: localUrl(process.env.DATABASE_URL),
        REDIS_URL: localUrl(process.env.REDIS_URL),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const record = (chunk: Buffer) => (this.output += chunk.toString());
    child.stdout.on('data', record);
    child.stderr.on('data', record);
    const killOnExit = () => child.kill('SIGKILL');
    process.once('exit', killOnExit);
    let exited = false;
    child.once('exit', () => {
      exited = true;
      process.off('exit', killOnExit);
      if (this.process === child) this.process = undefined;
    });
    this.process = child;

    const deadline = Date.now() + STARTUP_MS;
    while (Date.now() < deadline && !exited) {
      const healthy = await fetch(`http://127.0.0.1:${this.port}/api/health`).then(
        (response) => response.ok,
        () => false,
      );
      if (healthy) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await this.stop();
    throw new Error(`the API did not start:\n${this.output}`);
  }

  /** Stops the server (SIGTERM, then SIGKILL after `STOP_MS`) and waits until it has exited. */
  async stop(): Promise<void> {
    if (this.process) await stopChild(this.process, { timeoutMs: STOP_MS });
  }

  /**
   * Sends the context's board sockets to this server, while it runs and `open()` says
   * so; otherwise they are closed at once, as when a server is down.
   */
  async route(context: BrowserContext, open: () => boolean = () => true): Promise<void> {
    await context.routeWebSocket(/\/api\/sync\//, (page) => {
      if (!this.running || !open()) {
        void page.close();
        return;
      }
      const { pathname, search } = new URL(page.url());
      const server = new WebSocket(`ws://127.0.0.1:${this.port}${pathname}${search}`);
      server.binaryType = 'arraybuffer';
      const early: (string | Uint8Array<ArrayBuffer>)[] = [];
      page.onMessage((received) => {
        const message = typeof received === 'string' ? received : new Uint8Array(received);
        if (server.readyState === WebSocket.OPEN) server.send(message);
        else early.push(message);
      });
      server.addEventListener('open', () => {
        for (const message of early.splice(0)) server.send(message);
      });
      server.addEventListener('message', ({ data }: MessageEvent<string | ArrayBuffer>) => {
        page.send(typeof data === 'string' ? data : Buffer.from(data));
      });
      server.addEventListener('close', ({ code, reason }) => {
        void page.close({ code, reason }).catch(() => undefined);
      });
      page.onClose(() => server.close());
    });
  }
}
