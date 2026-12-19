import type { NewBoardObject } from '@nook/shared';
import type { Page } from '@playwright/test';

/** What the perf specs share: the local CPU throttle, and a board's worth of objects. */

/**
 * Headless Chromium on shared CI runners renders in software and lands around 38-59 FPS,
 * so the floor has headroom. A local GPU always hits 60 FPS, which would hide a
 * regression CI catches, so local runs throttle the CPU through CDP to approximate CI
 * and are judged against the same floor. CI runs unthrottled: the runners are slow
 * already. `PERF_CPU_THROTTLE` overrides the local rate; 1 disables throttling.
 * Calibrated on an M-series Mac: at 3x today's code pans all on screen at ~43-47 FPS;
 * drawing every object twice drops it to ~28 FPS and fails. 4x is already at the floor.
 */
export const MIN_FPS = 30;
const DEFAULT_LOCAL_THROTTLE = 3;

export function cpuThrottleRate(): number {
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

/** `count` objects in a grid, a quarter each of notes, labeled rectangles, arrows and pen strokes. */
export function seedObjects(count: number): NewBoardObject[] {
  const objects: NewBoardObject[] = [];
  for (let i = 0; i < count; i++) {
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

/**
 * The "reasonable broadband connection" PRD §5.1 measures load against: 10 Mbit/s down,
 * 5 Mbit/s up, 40 ms round trips (Lighthouse's desktop profile). Chromium's DevTools
 * protocol applies it to WebSocket frames too.
 */
export const BROADBAND = {
  offline: false,
  latency: 40,
  downloadThroughput: 10_000_000 / 8,
  uploadThroughput: 5_000_000 / 8,
} as const;

/**
 * Puts `page` on the broadband link, with an empty HTTP cache like a first visit, and the
 * local CPU throttle. Chromium only.
 */
export async function firstVisitOnBroadband(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', BROADBAND);
  const throttle = cpuThrottleRate();
  if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  return throttle;
}

/** The value at `fraction` (0.95 for P95) of `samples`, nearest-rank. */
export function percentile(samples: readonly number[], fraction: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[rank - 1] ?? Number.NaN;
}
