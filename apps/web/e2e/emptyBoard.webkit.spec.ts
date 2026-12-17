import { expect, test } from '@playwright/test';
import { card, emptyState, objects, openBoard, railButton } from './emptyBoardPage';

/** The empty board (#18) in WebKit: its fonts, its cards, and pointer events through it. */

test('the empty state renders, its cards pick tools, and a double-click drops a note (WebKit)', async ({
  page,
}) => {
  await openBoard(page);
  const heading = emptyState(page).getByRole('heading', { name: 'A fresh nook.' });
  await expect(heading).toHaveCSS('font-family', /Fraunces/);

  await card(page, 'Shape').click();
  await expect(railButton(page, 'Rectangle')).toHaveAttribute('aria-pressed', 'true');
  await card(page, 'Sticky note').click();
  await expect(railButton(page, 'Sticky note')).toHaveAttribute('aria-pressed', 'true');
  await railButton(page, 'Select').click();

  await heading.dblclick();
  await expect.poll(async () => (await objects(page)).map((o) => o.type)).toEqual(['sticky']);
  await expect(emptyState(page)).toHaveCount(0);
});
