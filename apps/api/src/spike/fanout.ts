import { openSocket, probeFrame, randomClientId, readProbes, type SpikeTarget } from './client';
import { summarize, type LatencySummary } from './stats';

export interface FanoutOptions extends SpikeTarget {
  clients: number;
  messagesPerClient: number;
  intervalMs: number;
  /** How long to wait for stragglers after the last send. */
  settleMs: number;
  /** An existing board's slug. */
  room: string;
}

export interface FanoutResult {
  room: string;
  clients: number;
  connected: number;
  connectErrors: string[];
  /** Connections per gateway instance id (`x-nook-instance`). */
  instances: Record<string, number>;
  connectMs: LatencySummary;
  expected: number;
  delivered: number;
  duplicates: number;
  deliveryRate: number;
  latencyMs: LatencySummary;
}

interface Probe {
  c: number;
  s: number;
  t: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Opens N sockets in one room; every socket sends M timestamped messages; every
 * other socket should receive each one exactly once. Sender and receivers share
 * this machine's clock, so latency is one-way end to end through the gateway.
 */
export async function runFanout(options: FanoutOptions): Promise<FanoutResult> {
  const { room } = options;
  const settled = await Promise.allSettled(
    Array.from({ length: options.clients }, () => openSocket(options, room)),
  );
  const sockets = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const connectErrors = settled.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []));

  const instances: Record<string, number> = {};
  for (const { instance } of sockets) {
    const key = instance ?? 'unknown';
    instances[key] = (instances[key] ?? 0) + 1;
  }

  const latencies: number[] = [];
  let duplicates = 0;
  sockets.forEach(({ ws }) => {
    const seen = new Set<string>();
    ws.on('message', (raw: Buffer) => {
      for (const probe of readProbes(new Uint8Array(raw)) as Probe[]) {
        const key = `${probe.c}:${probe.s}`;
        if (seen.has(key)) {
          duplicates += 1;
          continue;
        }
        seen.add(key);
        latencies.push(Date.now() - probe.t);
      }
    });
  });

  const clientIds = sockets.map(() => randomClientId());
  for (let s = 0; s < options.messagesPerClient; s += 1) {
    sockets.forEach(({ ws }, c) =>
      ws.send(probeFrame(clientIds[c] ?? 0, s + 1, { c, s, t: Date.now() } satisfies Probe)),
    );
    await sleep(options.intervalMs);
  }
  await sleep(options.settleMs);

  await Promise.all(
    sockets.map(
      ({ ws }) =>
        new Promise<void>((resolve) => {
          ws.once('close', () => resolve());
          ws.close();
        }),
    ),
  );

  const expected = sockets.length * (sockets.length - 1) * options.messagesPerClient;
  return {
    room,
    clients: options.clients,
    connected: sockets.length,
    connectErrors,
    instances,
    connectMs: summarize(sockets.map((s) => s.connectMs)),
    expected,
    delivered: latencies.length,
    duplicates,
    deliveryRate: expected === 0 ? Number.NaN : latencies.length / expected,
    latencyMs: summarize(latencies),
  };
}
