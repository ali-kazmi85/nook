// Pure planning for scripts/services.mjs: argument parsing, container names, `docker run`
// arguments and the env lines to export. No I/O here, so it is unit-tested directly.

export const USAGE = [
  'usage: pnpm -s services:up <name> [--redis-user <user>]...',
  '       pnpm -s services:down <name>',
  '  <name>  per-agent name, e.g. builder-111 or qa-111 (a-z, 0-9, -)',
  '  --redis-user  adds a Redis ACL user (password = user name) and prints REDIS_URL_<USER>',
].join('\n');

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REDIS_USER = /^[a-z][a-z0-9_]{0,29}$/;
export const LABEL = 'nook.services';

/** @param {string} message */
const usageError = (message) => new Error(`${message}\n${USAGE}`);

/**
 * @typedef {{ command: 'up' | 'down', name: string, redisUsers: string[] }} Args
 * @param {string[]} argv arguments after `node scripts/services.mjs`
 * @returns {Args}
 */
export function parseArgs(argv) {
  const [command, name, ...rest] = argv;
  if (command !== 'up' && command !== 'down') throw usageError(`unknown command: ${command ?? ''}`);
  if (!name || !NAME.test(name)) throw usageError(`invalid name: ${name ?? '(missing)'}`);
  /** @type {string[]} */
  const redisUsers = [];
  for (let i = 0; i < rest.length; i += 2) {
    const user = rest[i + 1];
    if (command !== 'up' || rest[i] !== '--redis-user')
      throw usageError(`unknown option: ${rest[i]}`);
    if (!user || !REDIS_USER.test(user) || user === 'default') {
      throw usageError(`invalid Redis user: ${user ?? '(missing)'}`);
    }
    if (!redisUsers.includes(user)) redisUsers.push(user);
  }
  return { command, name, redisUsers };
}

/** @param {string} name */
export function containerNames(name) {
  return { pg: `nook-svc-${name}-pg`, redis: `nook-svc-${name}-redis` };
}

/**
 * `docker ps` arguments listing this agent's containers as `<id>\t<name>` lines: both
 * its label and one of its two exact names must match.
 * @param {string} name
 */
export function ownedContainersArgs(name) {
  return [
    'ps',
    '-a',
    '--filter',
    `label=${LABEL}=${name}`,
    '--filter',
    `name=^/nook-svc-${name}-(pg|redis)$`,
    '--format',
    '{{.ID}}\t{{.Names}}',
  ];
}

/**
 * `docker run` arguments. Host ports are left for Docker to pick (`127.0.0.1::<port>`),
 * so two agents never race for the same port, and only loopback is published.
 * @param {string} name
 * @param {string[]} redisUsers
 */
export function runArgs(name, redisUsers) {
  const names = containerNames(name);
  const common = ['run', '-d', '--rm', '--label', `${LABEL}=${name}`];
  const acl = redisUsers.flatMap((user) => ['--user', user, 'on', `>${user}`, '~*', '&*', '+@all']);
  return {
    pg: [
      ...common,
      '--name',
      names.pg,
      '-e',
      'POSTGRES_USER=nook',
      '-e',
      'POSTGRES_PASSWORD=nook',
      '-e',
      'POSTGRES_DB=nook',
      '-p',
      '127.0.0.1::5432',
      'postgres:17',
    ],
    redis: [
      ...common,
      '--name',
      names.redis,
      '-p',
      '127.0.0.1::6379',
      'redis:7',
      'redis-server',
      '--save',
      '',
      '--appendonly',
      'no',
      ...acl,
    ],
  };
}

/**
 * The host port from `docker port <container> <port>/tcp` output.
 * @param {string} output
 */
export function parsePort(output) {
  const match = /^127\.0\.0\.1:(\d+)$/m.exec(output);
  if (!match) throw new Error(`unexpected docker port output: ${output.trim()}`);
  return Number(match[1]);
}

/** @param {number} port */
export const databaseUrl = (port) => `postgres://nook:nook@localhost:${port}/nook`;

/**
 * @param {number} port
 * @param {string} [user]
 */
export const redisUrl = (port, user) =>
  user ? `redis://${user}:${user}@localhost:${port}` : `redis://localhost:${port}`;

/**
 * Shell `export` lines for `eval "$(pnpm -s services:up <name>)"`.
 * @param {{ pgPort: number, redisPort: number, redisUsers: string[] }} ports
 */
export function exportLines({ pgPort, redisPort, redisUsers }) {
  return [
    `export DATABASE_URL=${databaseUrl(pgPort)}`,
    `export REDIS_URL=${redisUrl(redisPort)}`,
    ...redisUsers.map(
      (user) => `export REDIS_URL_${user.toUpperCase()}=${redisUrl(redisPort, user)}`,
    ),
  ];
}
