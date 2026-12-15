import { healthResponseSchema } from '@nook/shared';
import { expect, test } from '@playwright/test';

test('the built web app proxies /api to a healthy API', async ({ request }) => {
  const res = await request.get('/api/health');

  expect(res.status()).toBe(200);
  expect(healthResponseSchema.parse(await res.json()).ok).toBe(true);
});
