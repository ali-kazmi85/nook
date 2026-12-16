import { test } from '@playwright/test';
import { expectMoveAndResize } from './selectionBoard';

/** Moving and resizing (#13) in WebKit, whose mouse and pointer events Konva handles separately. */

test('a note moves by drag and resizes by its corner handle (WebKit)', async ({ page }) => {
  await expectMoveAndResize(page);
});
