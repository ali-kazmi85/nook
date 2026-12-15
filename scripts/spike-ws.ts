// T04 spike: load-test the WebSocket gateway on a deployment.
//
//   pnpm spike:ws <base-url> --board <slug> [--clients 20] [--messages 20] [--interval 100]
//                [--runs 1] [--rotate [--rotate-probe 10000] [--rotate-timeout 420000]]
//
// `--board` must name an existing board: the gateway (#19) refuses unknown boards.
// Probes travel as awareness frames and liveness checks as heartbeats (ADR-003).
// `--runs 0 --rotate` skips the fan-out runs. `--rotate-probe 0` holds the socket idle.
// The gateway allows 60 connections per IP per minute and 8 open sockets per IP
// per instance (ADR-007), so keep --clients at 8 or less unless the sockets spread
// over instances, and space runs out.
//
// Protected Vercel previews: export VERCEL_AUTOMATION_BYPASS_SECRET and the
// script sends it as `x-vercel-protection-bypass` on every upgrade.
import { parseArgs } from 'node:util';
import { runFanout } from '../apps/api/src/spike/fanout';
import { estimateSessionCommands, type SessionShape } from '../apps/api/src/spike/quota';
import { runRotate } from '../apps/api/src/spike/rotate';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    board: { type: 'string' },
    clients: { type: 'string', default: '20' },
    messages: { type: 'string', default: '20' },
    interval: { type: 'string', default: '100' },
    settle: { type: 'string', default: '3000' },
    runs: { type: 'string', default: '1' },
    rotate: { type: 'boolean', default: false },
    'rotate-timeout': { type: 'string', default: '420000' },
    'rotate-probe': { type: 'string', default: '10000' },
  },
});

const baseUrl = positionals[0];
const room = values.board;
if (!baseUrl || !room) {
  console.error(
    'usage: pnpm spike:ws <base-url> --board <slug> [--clients N] [--messages M] [--rotate]',
  );
  process.exit(2);
}

const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
const headers: Record<string, string> = bypass ? { 'x-vercel-protection-bypass': bypass } : {};
const target = { baseUrl, headers, room };

for (let run = 1; run <= Number(values.runs); run += 1) {
  const result = await runFanout({
    ...target,
    clients: Number(values.clients),
    messagesPerClient: Number(values.messages),
    intervalMs: Number(values.interval),
    settleMs: Number(values.settle),
  });
  console.log(JSON.stringify({ event: 'fanout', run, ...result }));
}

if (values.rotate) {
  console.error('Holding a socket open until the server rotates it (up to ~7 min)...');
  const result = await runRotate({
    ...target,
    timeoutMs: Number(values['rotate-timeout']),
    probeEveryMs: Number(values['rotate-probe']),
  });
  console.log(JSON.stringify({ event: 'rotate', ...result }));
}

const session: SessionShape = {
  participants: 4,
  minutes: 60,
  cursorHz: 15,
  activeShare: 1,
  docUpdatesPerMinute: 30,
  instances: 4,
  coalesceHz: null,
  rotateSeconds: 280,
  countDeliveries: false,
};
for (const [label, shape] of [
  ['worst case: always moving, no coalescing, 4 instances', session],
  ['coalesced 10 Hz/instance, 2 instances', { ...session, coalesceHz: 10, instances: 2 }],
  [
    'realistic: cursors move 30% of the time, coalesced',
    { ...session, activeShare: 0.3, coalesceHz: 10, instances: 2 },
  ],
] as const) {
  console.log(JSON.stringify({ event: 'quota', label, ...estimateSessionCommands(shape) }));
}
