// Local Postgres 17 and Redis 7 for one agent, in Docker containers named after it.
//   pnpm -s services:up builder-111 > f.env     start, migrate, print export lines (`. f.env`)
//   pnpm -s services:down builder-111           stop and remove its own labelled containers only
// Never reads apps/api/.env.local or any hosted URL: the migration gets an explicit
// localhost DATABASE_URL. Progress goes to stderr; stdout carries only the export lines.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  containerNames,
  databaseUrl,
  exportLines,
  ownedContainersArgs,
  parseArgs,
  parsePort,
  runArgs,
} from './services-plan.mjs';

const exec = promisify(execFile);
const root = new URL('../', import.meta.url);
const READY_TIMEOUT_MS = 60_000;

/** @param {string[]} args */
async function docker(args) {
  const { stdout } = await exec('docker', args);
  return stdout;
}

/** @param {string} message */
const log = (message) => process.stderr.write(`services: ${message}\n`);

/**
 * Polls `docker exec <container> ...probe` until it succeeds.
 * @param {string} container
 * @param {string[]} probe
 */
async function waitReady(container, probe) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    try {
      await docker(['exec', container, ...probe]);
      return;
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`${container} not ready`, { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

/** @param {number} pgPort */
function migrate(pgPort) {
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', ['--filter', '@nook/api', 'exec', 'tsx', 'src/db/migrate-cli.ts'], {
      cwd: root,
      env: { ...process.env, DATABASE_URL: databaseUrl(pgPort) },
      stdio: ['ignore', process.stderr, process.stderr],
    });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve(undefined) : reject(new Error(`migration exited with ${code}`)),
    );
  });
}

/**
 * Removes containers this run started; one that is already gone is not an error.
 * @param {string[]} containers
 */
async function remove(containers) {
  for (const container of containers) {
    // Docker exits 0 for a missing container under `rm -f` (older versions exit 1), and
    // prints the name on stdout only when it removed one.
    let removed = false;
    try {
      removed = (await docker(['rm', '-f', container])).trim() === container;
    } catch (error) {
      const stderr = String(/** @type {{ stderr?: unknown }} */ (error).stderr ?? '');
      if (!/no such container/i.test(stderr)) throw error;
    }
    log(`${removed ? 'removed' : 'not running:'} ${container}`);
  }
}

/**
 * Removes this agent's containers: only those carrying its label *and* its names, so a
 * same-named container that `services:up` did not start survives.
 * @param {string} name
 */
async function down(name) {
  const owned = (await docker(ownedContainersArgs(name))).split('\n').filter(Boolean);
  if (owned.length === 0) log(`nothing running for ${name}`);
  for (const line of owned) {
    const [id = '', container = id] = line.split('\t');
    await docker(['rm', '-f', id]);
    log(`removed ${container}`);
  }
}

/** @param {import('./services-plan.mjs').Args} args */
async function up({ name, redisUsers }) {
  const names = containerNames(name);
  const run = runArgs(name, redisUsers);
  /** @type {string[]} */
  const started = [];
  try {
    for (const service of /** @type {const} */ (['pg', 'redis'])) {
      const container = names[service];
      await docker(run[service]);
      started.push(container);
      log(`started ${container}`);
    }
    await waitReady(names.pg, ['pg_isready', '-h', '127.0.0.1', '-U', 'nook']);
    await waitReady(names.redis, ['redis-cli', 'ping']);
    const pgPort = parsePort(await docker(['port', names.pg, '5432/tcp']));
    const redisPort = parsePort(await docker(['port', names.redis, '6379/tcp']));
    await migrate(pgPort);
    process.stdout.write(`${exportLines({ pgPort, redisPort, redisUsers }).join('\n')}\n`);
  } catch (error) {
    await remove(started);
    throw error;
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'up') await up(args);
  else await down(args.name);
} catch (error) {
  log(error instanceof Error ? error.message : String(error));
  const stderr = /** @type {{ stderr?: unknown }} */ (error).stderr;
  if (stderr) process.stderr.write(String(stderr));
  process.exitCode = 1;
}
