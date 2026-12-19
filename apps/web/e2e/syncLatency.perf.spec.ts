import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { createBoard, hasLocalDb, NO_DB_REASON } from './database';
import { joinLive } from './participants';
import { BROADBAND, cpuThrottleRate, percentile } from './perfBoard';
import { usePerfLock } from './perfLock';

/**
 * PRD §5.1 and §10: real-time updates reach other participants with a P95 under 200 ms
 * (#27). Two participants, each in their own browser context with 40 ms round trips to
 * the local gateway, which stores each update in Postgres and, when `REDIS_URL` is set
 * (CI), fans it out through Redis before relaying it. Each sample is from one participant adding a
 * note to the frame in which the other's doc holds it. The numbers go into docs/perf.md.
 */

const P95_TARGET_MS = 200;
const WARM_UP = 5;
const SAMPLES = 60;

usePerfLock();
test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);

type HooksWindow = Window & {
  __nookTest: { createObjects(o: unknown[]): string[]; objects(): { id: string }[] };
};

/**
 * Delays every board socket frame by half a broadband round trip, each way, in order.
 * Chromium's network emulation paces WebSocket bytes but adds no latency to their frames.
 */
async function broadbandLink(context: BrowserContext): Promise<void> {
  const oneWay = BROADBAND.latency / 2;
  await context.routeWebSocket(/\/api\/sync\//, (page) => {
    const server = page.connectToServer();
    page.onMessage((message) => setTimeout(() => server.send(message), oneWay));
    server.onMessage((message) => setTimeout(() => page.send(message), oneWay));
  });
}

async function throttleCpu(page: Page, rate: number): Promise<void> {
  if (rate <= 1) return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate });
}

/** Resolves with the wall-clock time of the first frame in which `page` holds `id`. */
function seen(page: Page, id: string): Promise<number> {
  return page.evaluate(
    (target) =>
      new Promise<number>((resolve) => {
        const check = () => {
          const hooks = (window as unknown as HooksWindow).__nookTest;
          if (hooks.objects().some((o) => o.id === target)) {
            resolve(performance.timeOrigin + performance.now());
          } else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }),
    id,
  );
}

/** Adds a note on `page` and returns its id and the wall-clock time it was added. */
function addProbe(page: Page, n: number): Promise<{ id: string; at: number }> {
  return page.evaluate((i) => {
    const at = performance.timeOrigin + performance.now();
    const [id = ''] = (window as unknown as HooksWindow).__nookTest.createObjects([
      {
        type: 'sticky',
        x: (i % 10) * 220,
        y: Math.floor(i / 10) * 220,
        rotation: 0,
        w: 200,
        h: 200,
        text: `probe ${i}`,
        color: 'butter',
        fontSize: 16,
      },
    ]);
    return { id, at };
  }, n);
}

test('an update reaches the other participant with a P95 under 200 ms', async ({
  browser,
}, testInfo) => {
  test.slow();
  const slug = await createBoard();
  const throttle = cpuThrottleRate();
  const alice = await joinLive(browser, slug, 'Alice', { setup: broadbandLink });
  const bob = await joinLive(browser, slug, 'Bob', { setup: broadbandLink });
  await Promise.all([throttleCpu(alice, throttle), throttleCpu(bob, throttle)]);

  const latencies: number[] = [];
  for (let i = 0; i < WARM_UP + SAMPLES; i++) {
    // The watcher starts once the note's (random) id is known, a few ms after it was
    // added: well before it can reach the other side over a link of 40 ms round trips.
    const probe = await addProbe(alice, i);
    const at = await seen(bob, probe.id);
    if (i >= WARM_UP) latencies.push(at - probe.at);
    await alice.waitForTimeout(100);
  }

  const p50 = Math.round(percentile(latencies, 0.5));
  const p95 = Math.round(percentile(latencies, 0.95));
  const max = Math.round(Math.max(...latencies));
  const description = `P50 ${p50} ms, P95 ${p95} ms, max ${max} ms over ${SAMPLES} updates (40 ms RTT each side, CPU throttle ${throttle}x)`;
  testInfo.annotations.push({ type: 'perf', description });
  console.log(`sync latency, ${description}`);
  expect(p95, description).toBeLessThan(P95_TARGET_MS);
  await Promise.all([alice.context().close(), bob.context().close()]);
});
