// Starts one local e2e server (#167), for `apps/web/playwright.config.ts`, and only
// calls it ready once it is this run's own. From the env:
//   E2E_SERVE_NAME     which server, for messages ("API", "web")
//   E2E_SERVE_PORT     the port it listens on
//   E2E_SERVE_URL      the URL that answers once it is up
//   E2E_SERVE_COMMAND  the shell command that starts it
// It exits 1 without starting the server if the port already answers on 127.0.0.1 or
// ::1. While the server starts, after every poll of its URL, and if it exits early, it
// checks who listens on the port: any process outside its own process tree, whatever
// that process answers (or doesn't), makes it stop its server and exit 1 with an error
// naming that process. Otherwise, once the URL answers, it prints `readyLine(name)` and
// runs until the server exits, with the server's exit code.
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  foreignListeners,
  foreignServerMessage,
  listeningHosts,
  processTree,
  readyLine,
  runTool,
} from './e2e-guard.mjs';

/**
 * Whether `url` answers as Playwright counts it (a 2xx or 3xx status).
 * @param {string} url
 * @returns {Promise<boolean>}
 */
function answers(url) {
  return new Promise((resolve) => {
    const req = request(url, { timeout: 2000 }, (res) => {
      res.resume();
      const status = res.statusCode ?? 0;
      resolve(status >= 200 && status < 400);
    });
    req.once('timeout', () => req.destroy());
    req.once('error', () => resolve(false));
    req.end();
  });
}

/**
 * Stops `pids` (the server and what it started): SIGTERM, then SIGKILL after a grace
 * period for any still alive.
 * @param {number[]} pids
 */
async function stopAll(pids) {
  const signal = (/** @type {number} */ pid, /** @type {NodeJS.Signals | 0} */ sig) => {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  const alive = pids.filter((pid) => signal(pid, 'SIGTERM'));
  for (let waited = 0; waited < 5000 && alive.some((pid) => signal(pid, 0)); waited += 100) {
    await sleep(100);
  }
  for (const pid of alive) if (signal(pid, 0)) signal(pid, 'SIGKILL');
}

/** This process's descendants: the server's shell, pnpm, and the server itself. */
async function ownDescendants() {
  const table = await runTool('ps', ['-A', '-o', 'pid=,ppid=']);
  if (table === undefined) return [];
  return [...processTree(process.pid, table)].filter((pid) => pid !== process.pid);
}

async function main() {
  const { E2E_SERVE_NAME: name, E2E_SERVE_URL: url, E2E_SERVE_COMMAND: command } = process.env;
  const port = Number(process.env.E2E_SERVE_PORT);
  if (!name || !url || !command || !Number.isInteger(port)) {
    console.error(
      'e2e-serve: needs E2E_SERVE_NAME, E2E_SERVE_PORT, E2E_SERVE_URL, E2E_SERVE_COMMAND',
    );
    return 2;
  }

  const hosts = await listeningHosts(port);
  if (hosts.length) {
    const listeners = await foreignListeners(port, process.pid);
    console.error(foreignServerMessage({ name, port, hosts, listeners }));
    return 1;
  }

  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('E2E_SERVE_')),
  );
  const server = spawn(command, { shell: true, stdio: 'inherit', env });
  console.log(`e2e-serve: ${name} starting on port ${port}`);
  /** @type {Promise<number>} */
  const exited = new Promise((resolve) => {
    // Killed by a signal (no exit code): a failure.
    server.once('exit', (code) => resolve(code ?? 1));
  });
  let serverExited = false;
  void exited.then(() => (serverExited = true));
  // Stopped by a signal: stop the whole server, not just its shell.
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP'])) {
    process.once(signal, () => void ownDescendants().then(stopAll));
  }

  // One check, after each poll and after an early exit: a server of ours that crashed
  // on bind, or a URL that never answers, still ends with the holder's name.
  let warned = false;
  for (;;) {
    // Read before the check, so the check that follows an early exit runs after it.
    const exitedBefore = serverExited;
    const answered = !exitedBefore && (await answers(url));
    const foreign = await foreignListeners(port, process.pid);
    if (foreign === undefined && !warned) {
      warned = true;
      console.error(
        `e2e-serve: lsof or ps is missing or timed out, so whether every server on ${port} is this run's own is unchecked`,
      );
    } else if (foreign?.length) {
      console.error(foreignServerMessage({ name, port, listeners: foreign }));
      await stopAll(await ownDescendants());
      return 1;
    }
    if (exitedBefore) return exited;
    if (answered) break;
    await sleep(200);
  }
  console.log(readyLine(name));
  return exited;
}

process.exitCode = await main();
