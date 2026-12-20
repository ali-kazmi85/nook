import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { containerNames, exportLines, parseArgs, parsePort, runArgs } from './services-plan.mjs';

describe('services plan', () => {
  it('parses up/down with a per-agent name and optional Redis ACL users', () => {
    expect(parseArgs(['up', 'builder-111'])).toEqual({
      command: 'up',
      name: 'builder-111',
      redisUsers: [],
    });
    expect(parseArgs(['up', 'qa-90', '--redis-user', 'b', '--redis-user', 'b'])).toEqual({
      command: 'up',
      name: 'qa-90',
      redisUsers: ['b'],
    });
    expect(parseArgs(['down', 'qa-90']).command).toBe('down');
  });

  it.each([
    [[]],
    [['start', 'qa-1']],
    [['up']],
    [['up', 'QA 1']],
    [['up', 'qa;rm -rf']],
    [['up', 'qa-1', '--redis-user']],
    [['up', 'qa-1', '--redis-user', 'default']],
    [['up', 'qa-1', '--redis-user', 'a:b']],
    [['up', 'qa-1', '--flag', 'x']],
    [['down', 'qa-1', '--redis-user', 'a']],
  ])('rejects %j with the usage text', (argv) => {
    expect(() => parseArgs(argv)).toThrow(/usage: pnpm -s services:up/);
  });

  it('names containers after the agent, so two agents never share one', () => {
    expect(containerNames('builder-111')).toEqual({
      pg: 'nook-svc-builder-111-pg',
      redis: 'nook-svc-builder-111-redis',
    });
    const a = Object.values(containerNames('builder-111'));
    const b = Object.values(containerNames('qa-111'));
    expect(a.filter((n) => b.includes(n))).toEqual([]);
  });

  it('publishes on loopback only, on a port Docker picks, with fresh unpersisted data', () => {
    const { pg, redis } = runArgs('qa-111', []);
    for (const args of [pg, redis]) {
      expect(args.slice(0, 3)).toEqual(['run', '-d', '--rm']);
      expect(args).toContain('nook.services=qa-111');
      const port = args[args.indexOf('-p') + 1];
      expect(port).toMatch(/^127\.0\.0\.1::\d+$/);
      expect(args).not.toContain('-v');
    }
    expect(pg).toContain('postgres:17');
    expect(pg[pg.indexOf('--name') + 1]).toBe('nook-svc-qa-111-pg');
    expect(redis).toContain('redis:7');
    expect(redis[redis.indexOf('--name') + 1]).toBe('nook-svc-qa-111-redis');
  });

  it('adds each Redis ACL user with full access and its name as password', () => {
    const { redis } = runArgs('qa-90', ['sub_a']);
    expect(redis.slice(redis.indexOf('--user'))).toEqual([
      '--user',
      'sub_a',
      'on',
      '>sub_a',
      '~*',
      '&*',
      '+@all',
    ]);
  });

  it('reads the host port from `docker port`', () => {
    expect(parsePort('127.0.0.1:55001\n')).toBe(55001);
    expect(() => parsePort('')).toThrow(/unexpected docker port output/);
  });

  it('prints localhost-only export lines', () => {
    expect(exportLines({ pgPort: 5001, redisPort: 6001, redisUsers: ['sub_a'] })).toEqual([
      'export DATABASE_URL=postgres://nook:nook@localhost:5001/nook',
      'export REDIS_URL=redis://localhost:6001',
      'export REDIS_URL_SUB_A=redis://sub_a:sub_a@localhost:6001',
    ]);
  });
});

// The CLI against a fake `docker` and `pnpm` on PATH, which log their arguments (and
// the DATABASE_URL the migration gets) to $FAKE_LOG. The fake `docker ps` filters
// $FAKE_CONTAINERS (`<id> <name> <nook.services label or ->` lines) like Docker does.
const FAKE_DOCKER = `#!/bin/sh
echo "docker $*" >> "$FAKE_LOG"
case "$1" in
  run)
    for a in "$@"; do [ "$prev" = --name ] && name=$a; prev=$a; done
    if [ "$name" = "$FAKE_CONFLICT" ]; then echo "Conflict. The container name is already in use" >&2; exit 125; fi
    echo 0123abcd ;;
  port) echo "127.0.0.1:$(( $(printf %s "$2" | cksum | cut -d' ' -f1) % 20000 + 30000 ))" ;;
  ps)
    for a in "$@"; do
      case "$a" in label=nook.services=*) label=\${a#label=nook.services=} ;; name=*) re=\${a#name=} ;; esac
    done
    printf '%s\n' "$FAKE_CONTAINERS" | while read -r id n l; do
      if { [ -z "$label" ] || [ "$l" = "$label" ]; } && printf '/%s\n' "$n" | grep -Eq "$re"; then printf '%s\t%s\n' "$id" "$n"; fi
    done ;;
  rm) echo "$3" ;;
esac
exit 0
`;
const FAKE_PNPM = `#!/bin/sh
echo "pnpm $* DATABASE_URL=$DATABASE_URL" >> "$FAKE_LOG"
exit "\${FAKE_MIGRATE_EXIT:-0}"
`;

/**
 * Each `up` is a Node process that starts a dozen shell processes (the fakes, and the
 * `cksum` and `grep` they run), and one test runs two at once. That takes well under a
 * second alone but can pass Vitest's 5 s default on a machine shared with other test
 * runs (#205). Nothing here waits on time: this only bounds a hang.
 */
const CLI_TEST_TIMEOUT_MS = 30_000;

describe('services CLI', { timeout: CLI_TEST_TIMEOUT_MS }, () => {
  const script = fileURLToPath(new URL('./services.mjs', import.meta.url));
  let dir = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-services-test-'));
    await writeFile(join(dir, 'docker'), FAKE_DOCKER);
    await writeFile(join(dir, 'pnpm'), FAKE_PNPM);
    await chmod(join(dir, 'docker'), 0o755);
    await chmod(join(dir, 'pnpm'), 0o755);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  async function cli(args: string[], env: Record<string, string> = {}) {
    const log = join(dir, `${args.join('_')}.log`);
    await writeFile(log, '');
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve) => {
        execFile(
          process.execPath,
          [script, ...args],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              FAKE_LOG: log,
              // A hosted URL in the caller's shell must never reach the migration.
              DATABASE_URL: 'postgres://user:pw@ep-x.us-east-1.aws.neon.tech/neondb',
              ...env,
            },
          },
          (error, stdout, stderr) =>
            resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
        );
      },
    );
    return { ...result, calls: (await readFile(log, 'utf8')).trim().split('\n') };
  }

  it('lets two agents start at once, each with its own containers, ports and URLs', async () => {
    const [a, b] = await Promise.all([
      cli(['up', 'builder-7']),
      cli(['up', 'qa-7', '--redis-user', 'sub_a']),
    ]);
    for (const [run, name] of [
      [a, 'builder-7'],
      [b, 'qa-7'],
    ] as const) {
      expect(run.code).toBe(0);
      const containers = run.calls.flatMap((c) => c.match(/nook-svc-[a-z0-9-]+/g) ?? []);
      expect(new Set(containers)).toEqual(
        new Set([`nook-svc-${name}-pg`, `nook-svc-${name}-redis`]),
      );
      expect(run.stdout).toMatch(
        /^export DATABASE_URL=postgres:\/\/nook:nook@localhost:\d+\/nook$/m,
      );
      expect(run.stdout).toMatch(/^export REDIS_URL=redis:\/\/localhost:\d+$/m);
      const migration = run.calls.find((c) => c.startsWith('pnpm '));
      expect(migration).toMatch(
        /^pnpm --filter @nook\/api exec tsx src\/db\/migrate-cli\.ts DATABASE_URL=postgres:\/\/nook:nook@localhost:\d+\/nook$/,
      );
      expect(run.calls.join('\n')).not.toMatch(/neon\.tech|env-file|\.env/);
    }
    expect(a.stdout).not.toEqual(b.stdout);
    expect(b.stdout).toMatch(/^export REDIS_URL_SUB_A=redis:\/\/sub_a:sub_a@localhost:\d+$/m);
  });

  it('migrates only after both services answer their readiness probes', async () => {
    const { calls } = await cli(['up', 'builder-8']);
    const index = (prefix: string) => calls.findIndex((c) => c.startsWith(prefix));
    expect(index('docker exec nook-svc-builder-8-pg pg_isready')).toBeGreaterThan(-1);
    expect(index('docker exec nook-svc-builder-8-redis redis-cli ping')).toBeGreaterThan(-1);
    expect(index('pnpm ')).toBeGreaterThan(index('docker exec nook-svc-builder-8-redis'));
  });

  it('stops only its own labelled containers', async () => {
    const { code, calls } = await cli(['down', 'qa-7'], {
      FAKE_CONTAINERS: [
        'a1 nook-svc-qa-7-pg qa-7',
        'a2 nook-svc-qa-7-redis qa-7',
        'b1 nook-svc-qa-7-2-pg qa-7-2',
        'c1 nook-svc-qa-70-redis qa-70',
        'd1 nook-svc-qa-7-pg-old qa-7',
      ].join('\n'),
    });
    expect(code).toBe(0);
    expect(calls.filter((c) => c.startsWith('docker rm'))).toEqual([
      'docker rm -f a1',
      'docker rm -f a2',
    ]);
  });

  it('leaves a same-named container it did not label running', async () => {
    const { code, stderr, calls } = await cli(['down', 'qa-7'], {
      FAKE_CONTAINERS: ['a1 nook-svc-qa-7-pg qa-7', 'x9 nook-svc-qa-7-redis -'].join('\n'),
    });
    expect(code).toBe(0);
    expect(calls.filter((c) => c.startsWith('docker rm'))).toEqual(['docker rm -f a1']);
    expect(stderr).toContain('removed nook-svc-qa-7-pg');
    expect(stderr).not.toContain('nook-svc-qa-7-redis');
  });

  it('removes what it started when a later step fails, and prints no exports', async () => {
    const { code, stdout, calls } = await cli(['up', 'builder-9'], { FAKE_MIGRATE_EXIT: '1' });
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(calls.slice(-2)).toEqual([
      'docker rm -f nook-svc-builder-9-pg',
      'docker rm -f nook-svc-builder-9-redis',
    ]);
  });

  it('never removes a same-named container it did not start', async () => {
    const { code, stdout, stderr, calls } = await cli(['up', 'builder-10'], {
      FAKE_CONFLICT: 'nook-svc-builder-10-pg',
    });
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toMatch(/already in use/);
    expect(calls.filter((c) => c.startsWith('docker rm'))).toEqual([]);
  });
});
