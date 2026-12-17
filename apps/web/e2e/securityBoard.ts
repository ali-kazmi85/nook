import { expect, type Page } from '@playwright/test';
import { createBoard } from './database';

/**
 * Opens a real board under the SPA's CSP (#24), places a note with the tool rail, and
 * checks that the page went Live over the same-origin WebSocket, the canvas and fonts
 * loaded, and nothing the app does violated the policy. Shared by Chromium and WebKit,
 * which match `connect-src 'self'` against `ws:` URLs in their own ways.
 */
export async function expectBoardRunsUnderCsp(page: Page) {
  const slug = await createBoard();
  await page.addInitScript(() => {
    const violations: string[] = [];
    Object.assign(window, { __violations: violations });
    document.addEventListener('securitypolicyviolation', (event) =>
      violations.push(`${event.violatedDirective} ${event.blockedURI}`),
    );
    sessionStorage.setItem('nook:display-name', 'Ali');
  });
  const response = await page.goto(`/b/${slug}`);
  expect(response?.headers()['content-security-policy']).toContain("connect-src 'self'");
  await expect(page.getByRole('banner').getByRole('status')).toHaveText('Live');

  await page
    .getByRole('toolbar', { name: 'Tools' })
    .getByRole('button', { name: 'Sticky note', exact: true })
    .click();
  const box = await page.getByRole('main', { name: 'Board' }).boundingBox();
  if (!box) throw new Error('board not visible');
  await page.mouse.click(box.x + 400, box.y + 300);
  await page.keyboard.type('under the policy');
  await page.keyboard.press('Escape');

  const state = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      violations: (window as unknown as { __violations: string[] }).__violations,
      fonts: [...document.fonts].filter((font) => font.status === 'loaded').length,
      canvases: document.querySelectorAll('canvas').length,
    };
  });
  expect(state.violations).toEqual([]);
  expect(state.fonts).toBeGreaterThan(0);
  expect(state.canvases).toBeGreaterThan(0);
}
