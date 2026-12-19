import { expect, test } from '@playwright/test';
import { createObject, MAX_STROKE_POINTS, type NewBoardObject } from '@nook/shared';
import { boardObjects } from './boardState';
import { layerShapes } from './objectLayers';
import { usePerfLock } from './perfLock';
import { createRelay } from './relayStub';
import { note } from './selectionBoard';

/**
 * A remote change on a board of hundreds of heavy strokes costs the receiver no long
 * main-thread task (#177). QA on #147 measured ~300 ms per tiny remote note on a board
 * of 430 strokes: all objects shared one Konva layer, so each change re-rasterized
 * every stroke. Two participants in their own browser contexts, through a relay.
 */

const STROKES = 430;
/** A long task is 50 ms; this leaves the throttled receiver room for Yjs and React. */
const MAX_TASK_MS = 100;
/** As `canvas.perf.spec.ts`: local runs throttle the CPU to approximate CI's runners. */
const LOCAL_THROTTLE = 3;

/** QA's board: `STROKES` dense pen strokes of 2,000 points, overlapping in rows. */
function strokes(): NewBoardObject[] {
  return Array.from({ length: STROKES }, (_, i) => ({
    type: 'stroke',
    x: 40 + (i % 100) * 12,
    y: 60 + Math.floor(i / 100) * 40,
    rotation: 0,
    points: Array.from({ length: MAX_STROKE_POINTS * 2 }, (_, p) =>
      p % 2 ? Math.sin(p / 40 + i) * 80.123 : p * 0.1371,
    ),
    color: 'ink',
    width: 3,
  }));
}

usePerfLock();

test('a remote note on a board of 430 heavy strokes costs the receiver no long task', async ({
  browser,
}, testInfo) => {
  test.slow();
  const relay = createRelay('perf-remote');
  for (const stroke of strokes()) createObject(relay.doc, stroke);
  const bob = await relay.join(browser, 'Bob');
  const alice = await relay.join(browser, 'Alice');
  await expect
    .poll(async () => (await boardObjects(bob)).length, { timeout: 60_000 })
    .toBe(STROKES);

  const throttle = process.env.CI ? 1 : LOCAL_THROTTLE;
  if (throttle > 1) {
    const cdp = await bob.context().newCDPSession(bob);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  }
  // Let loading settle, then watch Bob's main thread.
  await bob.waitForTimeout(2_000);
  await bob.evaluate(() => {
    const tasks: number[] = [];
    Object.assign(window, { __longTasks: tasks });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) tasks.push(Math.round(entry.duration));
    }).observe({ type: 'longtask' });
  });

  for (let i = 0; i < 3; i++) {
    await alice.evaluate(
      (object) =>
        (
          window as unknown as { __nookTest: { createObjects(o: unknown[]): string[] } }
        ).__nookTest.createObjects([object]),
      note(20 * i, 100),
    );
    await expect.poll(async () => (await boardObjects(bob)).length).toBe(STROKES + i + 1);
    await bob.waitForTimeout(500);
  }

  const tasks = await bob.evaluate(
    () => (window as unknown as { __longTasks: number[] }).__longTasks,
  );
  const longest = Math.max(0, ...tasks);
  const description = `longest task ${longest} ms over 3 remote notes (${STROKES} strokes, CPU throttle ${throttle}x; long tasks: ${JSON.stringify(tasks)})`;
  testInfo.annotations.push({ type: 'perf', description });
  console.log(`remote update, ${description}`);
  expect(longest, description).toBeLessThan(MAX_TASK_MS);
  // Drawn on the live layer, over the strokes.
  expect((await layerShapes(bob, 'Rect')).live).toBe(3);
});
