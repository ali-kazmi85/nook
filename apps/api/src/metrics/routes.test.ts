import {
  apiErrorSchema,
  MAX_METRIC_MS,
  MAX_METRICS_BODY_BYTES,
  MAX_REPORTED_RECONNECTS,
  MAX_SYNC_SAMPLES,
} from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { createMemoryRateLimiter } from '../rate-limit';
import { METRICS_BEACONS_PER_IP } from './routes';

function setup() {
  let t = 1_000_000;
  const lines: string[] = [];
  const app = createApp({
    version: 'test',
    metrics: {
      limiter: createMemoryRateLimiter(METRICS_BEACONS_PER_IP, () => t),
      clientIp: (c) => c.req.header('x-test-ip') ?? '203.0.113.1',
      log: (line) => lines.push(line),
    },
  });
  const post = (
    body: unknown,
    { type = 'text/plain;charset=UTF-8', ip }: { type?: string | null; ip?: string } = {},
  ) =>
    app.request('/api/metrics', {
      method: 'POST',
      headers: {
        ...(type === null ? {} : { 'content-type': type }),
        ...(ip ? { 'x-test-ip': ip } : {}),
      },
      // Bytes, so the platform adds no content type of its own (a string gets text/plain).
      body: new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)),
    });
  return { app, post, lines, advance: (ms: number) => (t += ms) };
}

const VALID = { loadMs: 1234, syncMs: [180, 95], reconnects: 1 };

async function expectError(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(apiErrorSchema.parse(await res.json()).error.code).toBe(code);
}

describe('POST /api/metrics', () => {
  it('logs a beacon as client_metrics and answers 204 with no body', async () => {
    const { post, lines } = setup();

    const res = await post(VALID);

    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { event: 'client_metrics', load_ms: 1234, sync_ms: [180, 95], reconnects: 1 },
    ]);
  });

  it('accepts application/json and a beacon without a load time', async () => {
    const { post, lines } = setup();

    const res = await post({ syncMs: [], reconnects: 0 }, { type: 'application/json' });

    expect(res.status).toBe(204);
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { event: 'client_metrics', sync_ms: [], reconnects: 0 },
    ]);
  });

  it('logs nothing but the numbers: not the address, the board or extra input', async () => {
    const { post, lines } = setup();

    await post(VALID, { ip: '198.51.100.7' });

    expect(lines.join('\n')).not.toContain('198.51.100.7');
    expect(Object.keys(JSON.parse(lines[0] ?? '{}') as object).sort()).toEqual(
      ['event', 'load_ms', 'reconnects', 'sync_ms'].sort(),
    );
  });

  it('refuses a body over the size limit with 413, and logs nothing', async () => {
    const { post, lines } = setup();
    const padded = JSON.stringify(VALID).padEnd(MAX_METRICS_BODY_BYTES + 1, ' ');

    await expectError(await post(padded), 413, 'payload_too_large');
    expect(lines).toEqual([]);
  });

  it('takes a body right at the size limit', async () => {
    const { post } = setup();
    const padded = JSON.stringify(VALID).padEnd(MAX_METRICS_BODY_BYTES, ' ');

    expect((await post(padded)).status).toBe(204);
  });

  it.each([
    ['form data', 'application/x-www-form-urlencoded'],
    ['no content type', null],
    ['a type that only starts like JSON', 'application/jsonx'],
  ])('refuses %s with 415', async (_name, type) => {
    const { post, lines } = setup();
    await expectError(await post(VALID, { type }), 415, 'unsupported_media_type');
    expect(lines).toEqual([]);
  });

  it.each([
    ['not JSON', '{"syncMs":'],
    ['empty', ''],
    ['whitespace only', '   \n'],
  ])('refuses a body that is %s with 400', async (_name, body) => {
    const { post, lines } = setup();
    await expectError(await post(body), 400, 'invalid_request');
    expect(lines).toEqual([]);
  });

  // The wire's input space: each field missing, of the wrong type, at and past its limits,
  // extra fields, and non-ASCII or whitespace-only strings where numbers belong.
  const samples = (n: number) => Array.from({ length: n }, (_, i) => i);
  const accepted: [string, unknown][] = [
    ['loadMs missing', { syncMs: [1], reconnects: 0 }],
    ['loadMs 0', { ...VALID, loadMs: 0 }],
    ['loadMs at its limit', { ...VALID, loadMs: MAX_METRIC_MS }],
    ['syncMs empty', { ...VALID, syncMs: [] }],
    ['syncMs at its sample limit', { ...VALID, syncMs: samples(MAX_SYNC_SAMPLES) }],
    ['a sample at its limit', { ...VALID, syncMs: [MAX_METRIC_MS] }],
    ['reconnects at its limit', { ...VALID, reconnects: MAX_REPORTED_RECONNECTS }],
  ];
  const refused: [string, unknown][] = [
    ['an array', [VALID]],
    ['null', null],
    ['a number', 5],
    ['a string', 'metrics'],
    ['syncMs missing', { loadMs: 1, reconnects: 0 }],
    ['reconnects missing', { loadMs: 1, syncMs: [] }],
    ['loadMs a string', { ...VALID, loadMs: '1234' }],
    ['loadMs null', { ...VALID, loadMs: null }],
    ['loadMs negative', { ...VALID, loadMs: -1 }],
    ['loadMs fractional', { ...VALID, loadMs: 1.5 }],
    ['loadMs past its limit', { ...VALID, loadMs: MAX_METRIC_MS + 1 }],
    ['syncMs a number', { ...VALID, syncMs: 5 }],
    ['syncMs past its sample limit', { ...VALID, syncMs: samples(MAX_SYNC_SAMPLES + 1) }],
    ['a sample past its limit', { ...VALID, syncMs: [MAX_METRIC_MS + 1] }],
    ['a sample negative', { ...VALID, syncMs: [-5] }],
    ['a sample a string', { ...VALID, syncMs: ['12'] }],
    ['a sample non-ASCII', { ...VALID, syncMs: ['١٢'] }],
    ['a sample whitespace only', { ...VALID, syncMs: [' '] }],
    ['reconnects a string', { ...VALID, reconnects: 'two' }],
    ['reconnects a boolean', { ...VALID, reconnects: true }],
    ['reconnects negative', { ...VALID, reconnects: -1 }],
    ['reconnects past its limit', { ...VALID, reconnects: MAX_REPORTED_RECONNECTS + 1 }],
    ['an extra field', { ...VALID, board: 'secret-board' }],
    ['an extra non-ASCII field', { ...VALID, ボード: 'x' }],
  ];

  it.each(accepted)('accepts %s', async (_name, body) => {
    const { post, lines } = setup();
    expect((await post(body)).status).toBe(204);
    expect(lines).toHaveLength(1);
  });

  it.each(refused)('refuses %s with 400, and logs nothing', async (_name, body) => {
    const { post, lines } = setup();
    await expectError(await post(body), 400, 'invalid_request');
    expect(lines).toEqual([]);
  });

  it('allows 60 beacons a minute per IP, then answers 429 with Retry-After until the window passes', async () => {
    const { post, lines, advance } = setup();
    for (let i = 0; i < METRICS_BEACONS_PER_IP.limit; i++) {
      expect((await post(VALID)).status).toBe(204);
    }

    const limited = await post(VALID);
    await expectError(limited, 429, 'rate_limited');
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(lines).toHaveLength(METRICS_BEACONS_PER_IP.limit);
    // Another address has its own budget.
    expect((await post(VALID, { ip: '198.51.100.9' })).status).toBe(204);

    advance(METRICS_BEACONS_PER_IP.windowMs + 1);
    expect((await post(VALID)).status).toBe(204);
  });

  it('counts refused beacons too, so junk cannot be sent without limit', async () => {
    const { post } = setup();
    for (let i = 0; i < METRICS_BEACONS_PER_IP.limit; i++) await post('junk');
    await expectError(await post(VALID), 429, 'rate_limited');
  });

  it('only takes POST', async () => {
    const { app } = setup();
    expect((await app.request('/api/metrics')).status).toBe(404);
  });
});
