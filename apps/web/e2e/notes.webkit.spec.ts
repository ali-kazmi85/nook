import { test } from '@playwright/test';
import { expectNoteTextRemeasuredAfterFontLoad } from './fontRemeasure';

/** Sticky notes (#12) in WebKit, which reports web-font loads differently from Chromium. */

test('note text is measured again once Inter has loaded (WebKit)', async ({ page }) => {
  await expectNoteTextRemeasuredAfterFontLoad(page);
});
