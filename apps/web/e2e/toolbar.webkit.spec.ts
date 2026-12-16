import { expect, test } from '@playwright/test';
import { click, note, objects, openBoard, seed, selection } from './selectionBoard';

/** The contextual toolbar (#14) in WebKit, where clicking a button doesn't focus it. */

test('a swatch and a font size apply to the selected note (WebKit)', async ({ page }) => {
  await openBoard(page);
  const [id] = await seed(page, [note(200, 250)]);
  await click(page, 300, 350);
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await bar.getByRole('button', { name: 'Sage' }).click();
  await bar.getByRole('button', { name: 'Font size' }).click();
  await bar.getByRole('button', { name: 'Small' }).click();
  await expect
    .poll(async () => (await objects(page))[0])
    .toMatchObject({
      id,
      color: 'sage',
      fontSize: 14,
    });
  expect(await selection(page)).toEqual([id]);
});
