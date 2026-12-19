import { expect, test, type Page } from '@playwright/test';
import { cpuThrottleRate, MIN_FPS, seedObjects } from './perfBoard';
import { usePerfLock } from './perfLock';
import { stubGateway } from './syncStub';

/**
 * Panning stays at 60 FPS with 1,000 objects (T10). Frame times come from a
 * requestAnimationFrame sampler in the page while every frame dispatches a wheel pan.
 */

const OBJECT_COUNT = 1000;
const FRAMES = 180;
interface Sample {
  fps: number;
  p95FrameMs: number;
}

/** Pans a little every animation frame and samples the frame times. */
function measurePan(page: Page): Promise<Sample> {
  return page.evaluate(async (frames): Promise<Sample> => {
    const canvas = document.querySelector('main[aria-label="Board"] > div');
    if (!canvas) throw new Error('no canvas');
    const times: number[] = [];
    await new Promise<void>((resolve) => {
      function frame(time: number) {
        times.push(time);
        if (times.length > frames) return resolve();
        const direction = times.length % 60 < 30 ? 1 : -1;
        canvas?.dispatchEvent(
          new WheelEvent('wheel', {
            deltaX: 6 * direction,
            deltaY: 3 * direction,
            clientX: 600,
            clientY: 400,
            bubbles: true,
            cancelable: true,
          }),
        );
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    const deltas = times.slice(1).map((t, i) => t - (times[i] ?? t));
    const total = (times.at(-1) ?? 0) - (times[0] ?? 0);
    const sorted = [...deltas].sort((a, b) => a - b);
    return {
      fps: (deltas.length / total) * 1000,
      p95FrameMs: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
    };
  }, FRAMES);
}

usePerfLock();

test('pans at 60 FPS with 1,000 objects', async ({ page }, testInfo) => {
  test.slow();
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'perf', displayName: 'Perf' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto('/b/perf');
  const zoom = page.getByRole('group', { name: 'Zoom' });
  const percent = zoom.getByRole('button', { name: /reset to 100%/ });
  await expect(percent).toHaveText('100%');

  const ids = await page.evaluate(
    (objects) =>
      (
        window as unknown as { __nookTest: { createObjects(o: unknown[]): string[] } }
      ).__nookTest.createObjects(objects),
    seedObjects(OBJECT_COUNT),
  );
  expect(ids).toHaveLength(OBJECT_COUNT);

  const throttle = cpuThrottleRate();
  if (throttle > 1) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  }

  const scenarios: [string, () => Promise<void>][] = [
    // Fit-to-content puts all 1,000 objects on screen.
    ['all on screen', () => zoom.getByRole('button', { name: 'Fit to content' }).click()],
    // At 50% about 200 objects are on screen with their text and shadows.
    [
      'at 50%',
      async () => {
        await percent.click();
        await zoom.getByRole('button', { name: 'Zoom out' }).click();
        await zoom.getByRole('button', { name: 'Zoom out' }).click();
        await expect(percent).toHaveText('50%');
      },
    ],
  ];
  for (const [name, setUp] of scenarios) {
    await setUp();
    const sample = await measurePan(page);
    const fps = Math.round(sample.fps * 10) / 10;
    const p95 = Math.round(sample.p95FrameMs * 10) / 10;
    const description = `${name}: ${fps} FPS, p95 frame ${p95} ms (${OBJECT_COUNT} objects, CPU throttle ${throttle}x)`;
    testInfo.annotations.push({ type: 'perf', description });
    console.log(`canvas pan, ${description}`);
    expect(sample.fps, description).toBeGreaterThanOrEqual(MIN_FPS);
  }
});
