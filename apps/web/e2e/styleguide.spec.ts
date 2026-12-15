import { expect, test, type Locator } from '@playwright/test';

const CLAY = 'rgb(176, 80, 44)';

async function focusRing(locator: Locator) {
  return locator.evaluate((el) => {
    const style = getComputedStyle(el);
    return { color: style.outlineColor, style: style.outlineStyle, width: style.outlineWidth };
  });
}

test.describe('/_styleguide', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1192, height: 1010 });
    await page.goto('/_styleguide');
    await expect(
      page.getByRole('heading', { name: 'Warm paper, soft ink, one clay accent.' }),
    ).toBeVisible();
  });

  test('renders every swatch and component', async ({ page }) => {
    for (const name of ['Paper', 'Surface', 'Line', 'Muted ink', 'Ink', 'Clay']) {
      await expect(page.getByText(name, { exact: true })).toBeVisible();
    }
    await expect(page.getByText('#B0502C')).toBeVisible();
    for (const note of ['Butter', 'Peach', 'Sage', 'Sky']) {
      await expect(page.getByText(note, { exact: true })).toBeVisible();
    }
    for (const person of ['You', 'Sara', 'Omar', 'Lena', 'Kofi']) {
      await expect(page.getByText(person, { exact: true })).toBeVisible();
    }
    await expect(page.getByRole('button', { name: 'Enter the nook' })).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Export' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy link' })).toHaveCount(2);
    await expect(page.getByRole('textbox', { name: 'Board name', exact: true })).toHaveValue(
      'Design sync',
    );
    await expect(
      page.getByRole('textbox', { name: 'Board name with helper' }),
    ).toHaveAccessibleDescription('Opens nook.app/b/design-sync');
    const pillText = {
      Live: 'rgb(63, 90, 68)',
      Reconnecting: 'rgb(115, 72, 17)',
      Offline: 'rgb(134, 47, 26)',
    };
    for (const [status, color] of Object.entries(pillText)) {
      const pill = page.getByRole('status').filter({ hasText: status });
      await expect(pill).toBeVisible();
      await expect(pill).toHaveCSS('color', color);
    }
    await expect(
      page.getByRole('group', { name: /^4 here: Sara, Omar, Lena, Ali$/ }),
    ).toBeVisible();
    await expect(page.getByRole('group', { name: /^Just you so far: Ali$/ })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Link copied' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Too many boards created');
  });

  test('uses the self-hosted brand fonts', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (req) => requests.push(req.url()));
    await page.reload();
    await page.evaluate(() => document.fonts.ready);

    const title = page.getByRole('heading', { level: 1 });
    await expect(title).toHaveCSS('font-family', /Fraunces Variable/);
    await expect(page.getByText('Body and notes')).toHaveCSS('font-family', /Inter Variable/);
    expect(await page.evaluate(() => document.fonts.check('500 52px "Fraunces Variable"'))).toBe(
      true,
    );
    const external = requests.filter((url) => !url.startsWith('http://localhost'));
    expect(external).toEqual([]);
  });

  test('components are keyboard reachable with a clay focus ring', async ({ page }) => {
    const stops: Locator[] = [
      page.getByRole('button', { name: 'Enter the nook' }).first(),
      page.getByRole('button', { name: 'Export' }),
      page.getByRole('button', { name: 'Copy link' }).first(),
      page.getByRole('textbox', { name: 'Board name', exact: true }),
    ];
    for (const stop of stops) {
      await page.keyboard.press('Tab');
      await expect(stop).toBeFocused();
      expect(await focusRing(stop)).toEqual({ color: CLAY, style: 'solid', width: '2px' });
    }

    const dismiss = page.getByRole('button', { name: 'Dismiss' });
    await dismiss.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(dismiss).toBeFocused();
    expect(await focusRing(dismiss)).toEqual({ color: CLAY, style: 'solid', width: '2px' });
    await page.keyboard.press('Enter');
    await expect(page.getByText('Link copied')).toBeHidden();

    const show = page.getByRole('button', { name: 'Show toast' });
    await show.focus();
    await page.keyboard.press('Space');
    await expect(page.getByText('Link copied')).toBeVisible();
  });

  test('typing in the input updates its value', async ({ page }) => {
    const input = page.getByRole('textbox', { name: 'Board name', exact: true });
    await input.fill('');
    await input.pressSequentially('Retro');
    await expect(input).toHaveValue('Retro');
  });

  test('disabled buttons are skipped by the keyboard', async ({ page }) => {
    await expect(page.getByRole('button', { name: 'Disabled' })).toBeDisabled();
    await page.getByRole('button', { name: 'Copy link' }).last().focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('textbox', { name: 'Board name with helper' })).toBeFocused();
  });
});
