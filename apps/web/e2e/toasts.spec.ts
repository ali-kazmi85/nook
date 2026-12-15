import { expect, test, type Page } from '@playwright/test';

const region = (page: Page) => page.getByRole('region', { name: 'Notifications' });

test.describe('toast provider', () => {
  test.beforeEach(async ({ page }) => {
    const start = new Date('2026-01-01T00:00:00Z');
    await page.clock.install({ time: start });
    await page.goto('/_styleguide');
    await expect(page.getByRole('heading', { name: 'Toast queue' })).toBeVisible();
    // Freeze time so only explicit runFor() calls advance toast timers.
    await page.clock.pauseAt(new Date(start.getTime() + 60_000));
  });

  test('useToast() shows a toast that auto-dismisses after 4 s', async ({ page }) => {
    await page.getByRole('button', { name: 'Queue toast' }).click();
    const toast = region(page).getByRole('status');
    await expect(toast).toHaveText('Queued toast 1');

    await page.clock.runFor(3_900);
    await expect(toast).toBeVisible();
    await page.clock.runFor(200);
    await expect(toast).toHaveCount(0);
  });

  test('the always-mounted toast region is a polite live region', async ({ page }) => {
    await expect(region(page)).toHaveAttribute('aria-live', 'polite');
    await expect(region(page)).toBeEmpty();
    await page.getByRole('button', { name: 'Queue toast' }).click();
    await expect(region(page)).toHaveAttribute('aria-live', 'polite');
  });

  test('error toasts are alerts and stay up for 6 s', async ({ page }) => {
    await page.getByRole('button', { name: 'Queue error' }).click();
    const alert = region(page).getByRole('alert');
    await expect(alert).toHaveText('Could not reach the server.');

    await page.clock.runFor(5_900);
    await expect(alert).toBeVisible();
    await page.clock.runFor(200);
    await expect(alert).toHaveCount(0);
  });

  test('stacks toasts oldest first and keeps at most three', async ({ page }) => {
    const queue = page.getByRole('button', { name: 'Queue toast' });
    for (let i = 0; i < 4; i++) await queue.click();

    await expect(region(page).getByRole('status')).toHaveText([
      'Queued toast 2',
      'Queued toast 3',
      'Queued toast 4',
    ]);
    const boxes = await region(page)
      .getByRole('status')
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
    expect(boxes).toEqual([...boxes].sort((a, b) => a - b));
  });

  test('repeating a message refreshes it instead of stacking a duplicate', async ({ page }) => {
    const repeat = page.getByRole('button', { name: 'Repeat toast' });
    await repeat.click();
    await page.clock.runFor(3_000);
    await repeat.click();

    const toast = region(page).getByText('Link copied to clipboard');
    await expect(toast).toHaveCount(1);
    await page.clock.runFor(3_000);
    await expect(toast).toBeVisible();
    await page.clock.runFor(1_100);
    await expect(toast).toHaveCount(0);
  });

  test('the dismiss button removes only that toast', async ({ page }) => {
    const queue = page.getByRole('button', { name: 'Queue toast' });
    await queue.click();
    await queue.click();

    const first = region(page).getByRole('status').filter({ hasText: 'Queued toast 1' });
    await first.getByRole('button', { name: 'Dismiss' }).click();
    await expect(region(page).getByRole('status')).toHaveText(['Queued toast 2']);
  });

  test('hovering a toast pauses its auto-dismiss', async ({ page }) => {
    await page.getByRole('button', { name: 'Queue toast' }).click();
    const toast = region(page).getByRole('status');
    await page.clock.runFor(2_000);

    await toast.hover();
    await page.clock.runFor(10_000);
    await expect(toast).toBeVisible();

    await page.mouse.move(0, 0);
    await page.clock.runFor(1_900);
    await expect(toast).toBeVisible();
    await page.clock.runFor(200);
    await expect(toast).toHaveCount(0);
  });

  test('keyboard focus inside a toast pauses its auto-dismiss', async ({ page }) => {
    await page.getByRole('button', { name: 'Queue toast' }).click();
    const toast = region(page).getByRole('status');
    await toast.getByRole('button', { name: 'Dismiss' }).focus();
    await page.clock.runFor(10_000);
    await expect(toast).toBeVisible();
  });

  test('a toast with duration null stays until dismissed', async ({ page }) => {
    await page.getByRole('button', { name: 'Queue sticky toast' }).click();
    const toast = region(page).getByRole('status');
    await page.clock.runFor(60_000);
    await expect(toast).toHaveText('This board is read-only.');

    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await expect(toast).toHaveCount(0);
  });

  test('the toast region sits at the bottom centre of the viewport', async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.getByRole('button', { name: 'Queue toast' }).click();
    await expect(region(page).getByRole('status')).toBeVisible();
    await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
    const box = await region(page).getByRole('status').boundingBox();
    expect(box).not.toBeNull();
    if (!box) return;
    expect(Math.abs(box.x + box.width / 2 - 600)).toBeLessThanOrEqual(1);
    expect(800 - (box.y + box.height)).toBeCloseTo(24, 0);
  });

  test('a touch tap does not pause auto-dismiss', async ({ page }) => {
    await page.getByRole('button', { name: 'Queue toast' }).click();
    const toast = region(page).getByRole('status');
    // A real tap fires a touch pointerover followed by a compatibility mouseover, and no
    // matching leave events until the next tap elsewhere.
    await toast.dispatchEvent('pointerover', { pointerType: 'touch', bubbles: true });
    await toast.dispatchEvent('mouseover', { bubbles: true });
    await page.clock.runFor(4_100);
    await expect(toast).toHaveCount(0);
  });
});
