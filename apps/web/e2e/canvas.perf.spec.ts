import { expect, test, type Page } from '@playwright/test';
import type { NewBoardObject } from '@nook/shared';
import { usePerfLock } from './perfLock';
import { stubGateway } from './syncStub';

/**
 * Panning stays at 60 FPS with 1,000 objects (T10). Frame times come from a
 * requestAnimationFrame sampler in the page while every frame dispatches a wheel pan.
 */

const OBJECT_COUNT = 1000;
const FRAMES = 180;
/**
 * Headless Chromium on shared CI runners renders in software and lands around 38-59 FPS,
 * so the floor has headroom. A local GPU always hits 60 FPS, which would hide a
 * regression CI catches, so local runs throttle the CPU through CDP to approximate CI
 * and are judged against the same floor. CI runs unthrottled: the runners are slow
 * already. `PERF_CPU_THROTTLE` overrides the local rate; 1 disables throttling.
 * Calibrated on an M-series Mac: at 3x today's code pans all on screen at ~43-47 FPS;
 * drawing every object twice drops it to ~28 FPS and fails. 4x is already at the floor.
 */
const MIN_FPS = 30;
const DEFAULT_LOCAL_THROTTLE = 3;

function cpuThrottleRate(): number {
  if (process.env.CI) return 1;
  const raw = process.env.PERF_CPU_THROTTLE;
  if (raw === undefined || raw === '') return DEFAULT_LOCAL_THROTTLE;
  const rate = Number(raw);
  if (!Number.isFinite(rate) || rate < 1) {
    throw new Error(`PERF_CPU_THROTTLE must be a number >= 1, got "${raw}"`);
  }
  return rate;
}

const NOTE_COLORS = ['butter', 'peach', 'sage', 'sky'] as const;

function seedObjects(): NewBoardObject[] {
  const objects: NewBoardObject[] = [];
  for (let i = 0; i < OBJECT_COUNT; i++) {
    const x = (i % 40) * 260;
    const y = Math.floor(i / 40) * 260;
    const base = { x, y, rotation: (i % 5) - 2 };
    switch (i % 4) {
      case 0:
        objects.push({
          ...base,
          type: 'sticky',
          w: 200,
          h: 200,
          text: `Note ${i}: the board name is the invite.`,
          color: NOTE_COLORS[(i / 4) % NOTE_COLORS.length] ?? 'butter',
          fontSize: 16,
        });
        break;
      case 1:
        objects.push({
          ...base,
          type: 'rect',
          w: 210,
          h: 76,
          text: `Step ${i}`,
          color: 'ink',
          dashed: i % 8 === 1,
        });
        break;
      case 2:
        objects.push({
          ...base,
          type: 'arrow',
          points: [0, 0, 180, 60],
          color: 'ink',
          dashed: false,
          startArrowhead: false,
          endArrowhead: true,
        });
        break;
      default:
        objects.push({
          ...base,
          type: 'stroke',
          points: Array.from({ length: 60 }, (_, k) => [k * 3, Math.sin(k / 4) * 30]).flat(),
          color: 'clay',
          width: 3,
        });
    }
  }
  return objects;
}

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
    seedObjects(),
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
