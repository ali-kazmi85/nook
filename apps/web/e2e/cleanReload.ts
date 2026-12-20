import { expect, type Page } from '@playwright/test';
import { SPA_SECURITY_HEADERS } from '../../../scripts/security-headers.mjs';
import { createBoard } from './database';
import { pill } from './participants';

/**
 * Loading and reloading the app logs no console errors and breaks no CSP rule (#238).
 * The production policy allows only the app's own stylesheets (`style-src 'self'`), so
 * any inline `<style>` the app (or a library it bundles) injected would show up here
 * as WebKit's "Refused to apply a stylesheet … style-src" console error.
 *
 * What QA saw in #176 came from Playwright, not the app: in WebKit, every
 * `page.screenshot()` appends a `<style>body {}</style>` to the page to sync
 * animations, which the policy refuses (one console error a screenshot). So these
 * checks take no screenshots.
 */

/** Everything that went wrong on the page: console errors, uncaught errors, CSP violations. */
async function watchProblems(page: Page): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  // A binding outlives reloads, unlike state kept in the page.
  await page.exposeFunction('__nookViolation', (violation: string) =>
    problems.push(`csp: ${violation}`),
  );
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __nookViolation(v: string): void }).__nookViolation;
      report(`${event.violatedDirective} ${event.blockedURI}`);
    });
    sessionStorage.setItem('nook:display-name', 'Ali');
  });
  return problems;
}

/**
 * Every stylesheet the page links has been applied, and the design system's own font
 * is in use: nothing the page needs was refused.
 */
async function expectStylesApplied(page: Page) {
  const styles = await page.evaluate(async () => {
    await document.fonts.ready;
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')];
    return {
      links: links.length,
      unapplied: links.filter((link) => link.sheet === null).map((link) => link.href),
      font: getComputedStyle(document.body).fontFamily,
    };
  });
  expect(styles.links).toBeGreaterThan(0);
  expect(styles.unapplied).toEqual([]);
  expect(styles.font).toContain('Inter');
}

/** The page, ready: the landing form, or a board that went Live. */
async function expectReady(page: Page, board: boolean) {
  if (board) await expect(pill(page)).toHaveText('Live');
  else await expect(page.getByRole('textbox', { name: 'Board name' })).toBeVisible();
  await expectStylesApplied(page);
}

/**
 * Opens the landing page or a fresh board under the production CSP, reloads it twice,
 * and checks that no load logged a console error or a CSP violation.
 */
export async function expectCleanLoadAndReload(page: Page, target: 'landing' | 'board') {
  const board = target === 'board';
  const path = board ? `/b/${await createBoard()}` : '/';
  const problems = await watchProblems(page);

  const response = await page.goto(path);
  expect(response?.headers()['content-security-policy']).toBe(
    SPA_SECURITY_HEADERS['Content-Security-Policy'],
  );
  await expectReady(page, board);
  for (let reload = 0; reload < 2; reload++) {
    await page.reload();
    await expectReady(page, board);
  }
  expect(problems).toEqual([]);
}
