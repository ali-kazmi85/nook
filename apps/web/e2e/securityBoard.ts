import { expect, type Page } from '@playwright/test';
import { createBoard } from './database';
import { exportAs, parseSvg, pngDimensions } from './exportBoard';

/**
 * Opens a real board under the SPA's CSP (#24), places a note with the tool rail, and
 * checks that the page went Live over the same-origin WebSocket, the canvas and fonts
 * loaded, the board exported as PNG and SVG (#25), and nothing the app does violated
 * the policy. Shared by Chromium and WebKit, which match `connect-src 'self'` against
 * `ws:` URLs in their own ways.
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
  // Clear of the empty board's welcome card, which takes clicks in the middle.
  await page.mouse.click(box.x + 200, box.y + 120);
  await expect(page.getByRole('textbox', { name: 'Note text' })).toBeFocused();
  await page.keyboard.type('under the policy');
  await page.keyboard.press('Escape');

  // Exports draw into a canvas (`toBlob`) and download through blob URLs (#25).
  const png = await exportAs(page, 'PNG');
  expect(pngDimensions(png.data).width).toBeGreaterThan(0);
  const svg = await exportAs(page, 'SVG');
  expect((await parseSvg(page, svg.data.toString('utf8'))).texts).toEqual(['under the policy']);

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
