import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * The boards REST API through the built web app's `/api` proxy, as two separate
 * browser contexts (two people typing the same name).
 */

const databaseUrl = process.env.DATABASE_URL;
const isLocalDb = (url: string | undefined) =>
  !!url && ['localhost', '127.0.0.1'].includes(new URL(url).hostname);

test.skip(
  !isLocalDb(databaseUrl) && !process.env.CI,
  'needs a local, migrated DATABASE_URL (CI provides one)',
);

test('two people typing the same name in different case land on one board', async ({ browser }) => {
  const id = randomUUID().slice(0, 8);
  const alice = await browser.newContext();
  const bob = await browser.newContext();

  const created = await alice.request.post('/api/boards', { data: { name: `Design Sync ${id}` } });
  const joined = await bob.request.post('/api/boards', {
    data: { name: `  design   SYNC ${id} ` },
  });
  const lookup = await bob.request.get(`/api/boards/design-sync-${id}`);

  expect(created.status()).toBe(201);
  expect(await created.json()).toEqual({
    slug: `design-sync-${id}`,
    displayName: `Design Sync ${id}`,
    created: true,
  });
  expect(await joined.json()).toEqual({
    slug: `design-sync-${id}`,
    displayName: `Design Sync ${id}`,
    created: false,
  });
  expect(await lookup.json()).toEqual({
    slug: `design-sync-${id}`,
    displayName: `Design Sync ${id}`,
  });
  expect(lookup.headers()['x-content-type-options']).toBe('nosniff');
  await Promise.all([alice.close(), bob.close()]);
});

test('invalid names and unknown boards get the error shape', async ({ request }) => {
  const invalid = await request.post('/api/boards', { data: { name: '!!!' } });
  const missing = await request.get(`/api/boards/missing-${randomUUID().slice(0, 8)}`);

  expect(invalid.status()).toBe(400);
  expect((await invalid.json()).error.code).toBe('invalid_board_name');
  expect(missing.status()).toBe(404);
  expect((await missing.json()).error.code).toBe('not_found');
});
