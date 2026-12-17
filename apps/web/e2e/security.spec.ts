import { expect, test } from '@playwright/test';
import { SPA_SECURITY_HEADERS } from '../../../scripts/security-headers.mjs';

/**
 * Security headers (PRD 5.4, #24). `vite preview` sends the same SPA headers as the
 * production build output (`scripts/security-headers.mjs`), and the API sets its own
 * through Hono's `secureHeaders` (`apps/api/src/app.ts`).
 */

const lower = (headers: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

test('pages and assets carry the SPA security headers', async ({ request }) => {
  const home = await request.get('/');
  const html = await home.text();
  const script = /<script type="module" crossorigin src="([^"]+)"/.exec(html)?.[1];
  const style = /<link rel="stylesheet" crossorigin href="([^"]+)"/.exec(html)?.[1];
  expect(script).toBeTruthy();
  expect(style).toBeTruthy();

  for (const path of ['/', '/b/some-board', script ?? '', style ?? '']) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    expect(response.headers(), path).toMatchObject(lower(SPA_SECURITY_HEADERS));
  }
});

test('API responses carry the API’s own, stricter headers', async ({ request }) => {
  for (const path of ['/api/health', '/api/no-such-route']) {
    const headers = (await request.get(path)).headers();
    expect(headers, path).toMatchObject({
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    });
    expect(headers['permissions-policy'], path).toBeUndefined();
  }
});
