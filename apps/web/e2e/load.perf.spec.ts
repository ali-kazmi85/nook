import { createObject } from '@nook/shared';
import { expect, test, type Browser, type Page } from '@playwright/test';
import * as Y from 'yjs';
import { createBoard, hasLocalDb, NO_DB_REASON, storeUpdate } from './database';
import { DESKTOP } from './participants';
import { firstVisitOnBroadband, percentile, seedObjects } from './perfBoard';
import { usePerfLock } from './perfLock';

/**
 * PRD §5.1 load targets, measured on a first visit over broadband (#27): the app loads in
 * under 3 s, and a typical board of 500 objects loads in under 2 s, both from navigation
 * start. Each is the median of a few first visits, each in a new context (an empty HTTP
 * cache and IndexedDB), after one visit that only warms up the local preview server. The
 * numbers go into docs/perf.md.
 */

const INITIAL_LOAD_MS = 3_000;
const BOARD_LOAD_MS = 2_000;
const BOARD_OBJECTS = 500;
const VISITS = 3;

usePerfLock();

/** The median of `VISITS` first visits, each timed by `visit` on a new page. */
async function medianVisit(
  browser: Browser,
  visit: (page: Page) => Promise<number>,
): Promise<{ ms: number; throttle: number; samples: number[] }> {
  const warmUp = await browser.newPage();
  await warmUp.goto('/');
  await warmUp.context().close();
  const samples: number[] = [];
  let throttle = 1;
  for (let i = 0; i < VISITS; i++) {
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    throttle = await firstVisitOnBroadband(page);
    samples.push(Math.round(await visit(page)));
    await context.close();
  }
  return { ms: percentile(samples, 0.5), throttle, samples };
}

test('the landing page loads in under 3 s on a first visit over broadband', async ({
  browser,
}, testInfo) => {
  const { ms, throttle, samples } = await medianVisit(browser, async (page) => {
    await page.goto('/');
    await expect(page.getByRole('textbox', { name: 'Board name' })).toBeEditable();
    return page.evaluate(() => performance.now());
  });

  const description = `landing page ready for typing in ${ms} ms, median of ${samples.join(', ')} (CPU throttle ${throttle}x)`;
  testInfo.annotations.push({ type: 'perf', description });
  console.log(`initial load, ${description}`);
  expect(ms, description).toBeLessThan(INITIAL_LOAD_MS);
});

test.describe('board load', () => {
  test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);

  test('a board of 500 objects loads in under 2 s on a first visit over broadband', async ({
    browser,
  }, testInfo) => {
    test.slow();
    const slug = await createBoard();
    const doc = new Y.Doc();
    for (const object of seedObjects(BOARD_OBJECTS)) createObject(doc, object);
    await storeUpdate(slug, Y.encodeStateAsUpdate(doc));

    const { ms, throttle, samples } = await medianVisit(browser, async (page) => {
      // When the board goes Live (its doc then holds the whole board), and the frame after.
      await page.addInitScript(() => {
        sessionStorage.setItem('nook:display-name', 'Perf');
        const loaded = new Promise<number>((resolve) => {
          const observer = new MutationObserver(() => {
            if (document.querySelector('header [data-status="live"]') === null) return;
            observer.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())));
          });
          observer.observe(document, { subtree: true, childList: true, attributes: true });
        });
        Object.assign(window, { __boardLoaded: loaded });
      });
      await page.goto(`/b/${slug}`);
      const loadedAt = await page.evaluate(
        () => (window as unknown as { __boardLoaded: Promise<number> }).__boardLoaded,
      );
      const objects = await page.evaluate(
        () =>
          (window as unknown as { __nookTest: { objects(): unknown[] } }).__nookTest.objects()
            .length,
      );
      expect(objects).toBe(BOARD_OBJECTS);
      return loadedAt;
    });

    const description = `${BOARD_OBJECTS}-object board Live and drawn in ${ms} ms, median of ${samples.join(', ')} (CPU throttle ${throttle}x)`;
    testInfo.annotations.push({ type: 'perf', description });
    console.log(`board load, ${description}`);
    expect(ms, description).toBeLessThan(BOARD_LOAD_MS);
  });
});
