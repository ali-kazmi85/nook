import { test } from '@playwright/test';
import { expectDrawThenErase } from './penBoard';

/** The pen and eraser (#15) in WebKit, whose pointer events differ from Chromium's. */

test('the pen draws a stroke and the eraser removes it (WebKit)', async ({ page }) => {
  await expectDrawThenErase(page);
});
