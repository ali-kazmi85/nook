// Who is listening on a local e2e port (#167). A local `pnpm test:e2e` only tests
// servers it started itself: before starting one it refuses a port that already
// answers, and before calling it ready it checks that every process listening on the
// port is its own. `e2e-serve.mjs` runs these checks around each local server.
import { execFile } from 'node:child_process';
import { connect } from 'node:net';

/** The line `e2e-serve.mjs` prints once its server is up and its own. */
export const readyLine = (/** @type {string} */ name) => `e2e-serve: ${name} ready`;

/** Where a server on `localhost` can listen: IPv4 and IPv6 loopback. */
export const LOOPBACK_HOSTS = /** @type {const} */ (['127.0.0.1', '::1']);

/**
 * Whether something accepts TCP connections on `host:port`.
 * @param {string} host
 * @param {number} port
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function accepts(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (/** @type {boolean} */ open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * The loopback addresses on which something already accepts connections on `port`.
 * Both are tried: a server bound to only one of them still answers `localhost`.
 * @param {number} port
 * @param {{ hosts?: readonly string[], timeoutMs?: number }} [options]
 * @returns {Promise<string[]>}
 */
export async function listeningHosts(port, { hosts = LOOPBACK_HOSTS, timeoutMs = 1000 } = {}) {
  const open = await Promise.all(hosts.map((host) => accepts(host, port, timeoutMs)));
  return hosts.filter((_, i) => open[i]);
}

/**
 * Runs a command, resolving its stdout, or `undefined` if it is missing or timed out.
 * A non-zero exit still resolves its stdout: `lsof` exits 1 when nothing matches.
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<string | undefined>}
 */
export function runTool(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000 }, (error, stdout) => {
      const missing = error && (error.code === 'ENOENT' || error.killed);
      resolve(missing ? undefined : stdout);
    });
  });
}

/** @typedef {(file: string, args: string[]) => Promise<string | undefined>} Tool */
/** @typedef {{ pid: number, command: string }} Listener */

/**
 * The processes listening on TCP `port`, any address, with their command lines, from
 * `lsof`; `undefined` where `lsof` isn't available.
 * @param {number} port
 * @param {Tool} [tool]
 * @returns {Promise<Listener[] | undefined>}
 */
export async function portListeners(port, tool = runTool) {
  const out = await tool('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp']);
  if (out === undefined) return undefined;
  const pids = [...new Set(out.match(/^p\d+$/gm) ?? [])].map((line) => Number(line.slice(1)));
  return Promise.all(
    pids.map(async (pid) => {
      const command = (await tool('ps', ['-o', 'command=', '-p', String(pid)]))?.trim();
      return { pid, command: command || '(command unknown)' };
    }),
  );
}

/**
 * `root` and every process descended from it, from `ps -A -o pid=,ppid=` output.
 * @param {number} root
 * @param {string} psTable
 * @returns {Set<number>}
 */
export function processTree(root, psTable) {
  /** @type {Map<number, number[]>} */
  const children = new Map();
  for (const line of psTable.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid === undefined || ppid === undefined || Number.isNaN(pid) || Number.isNaN(ppid)) {
      continue;
    }
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const tree = new Set([root]);
  const queue = [root];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    for (const child of children.get(pid) ?? []) {
      if (!tree.has(child)) {
        tree.add(child);
        queue.push(child);
      }
    }
  }
  return tree;
}

/**
 * The listeners on `port` that aren't `root` or its descendants, or `undefined` if
 * `lsof` or `ps` can't tell.
 * @param {number} port
 * @param {number} root
 * @param {Tool} [tool]
 * @returns {Promise<Listener[] | undefined>}
 */
export async function foreignListeners(port, root, tool = runTool) {
  const listeners = await portListeners(port, tool);
  const table = await tool('ps', ['-A', '-o', 'pid=,ppid=']);
  if (listeners === undefined || table === undefined) return undefined;
  const ours = processTree(root, table);
  return listeners.filter(({ pid }) => !ours.has(pid));
}

/**
 * The error a refused run prints: which server and port, who holds it where that's
 * known, and what to do about it.
 * @param {{ name: string, port: number, hosts?: string[], listeners?: Listener[] | undefined }} found
 * @returns {string}
 */
export function foreignServerMessage({ name, port, hosts = [], listeners }) {
  const where = hosts.length ? ` (answering on ${hosts.join(' and ')})` : '';
  const owners = listeners?.length
    ? listeners.map(({ pid, command }) => `    pid ${pid}: ${command.slice(0, 200)}`)
    : ['    pid unknown: lsof could not tell'];
  const kill = listeners?.length
    ? `kill ${listeners.map(({ pid }) => pid).join(' ')}`
    : `kill <pid>`;
  return [
    `e2e: the ${name} port ${port} is already in use${where} by a server this run didn't start,`,
    `so the run stops here instead of testing it (#167).`,
    ...owners,
    `  - Left over from an earlier run of yours? Stop it: ${kill}`,
    `  - Anyone else's (another agent's run)? Leave it running, and give this run other ports`,
    `    with E2E_WEB_PORT and E2E_API_PORT (see .claude/agents/builder.md).`,
    `  - To look yourself: lsof -nP -iTCP:${port} -sTCP:LISTEN`,
  ].join('\n');
}
