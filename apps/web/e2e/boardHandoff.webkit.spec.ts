import { test } from '@playwright/test';
import {
  expectBackBeforeOpenDrops,
  expectBackForwardLookUp,
  expectEnterSkipsLookup,
} from './boardHandoffFlow';

/**
 * Entering a board from the landing page hands the board page the board `POST
 * /api/boards` returned, so it isn't looked up again (#61), in WebKit:
 * Safari's own history traversal and module loading. Anything else that opens a
 * board (reload, a link, back and forward) still looks it up.
 */

test('entering from the landing page opens the board without looking it up again (WebKit)', async ({
  page,
}) => {
  await expectEnterSkipsLookup(page);
});

test('back and forward look the board up; entering again from the landing page does not (WebKit)', async ({
  page,
}) => {
  await expectBackForwardLookUp(page);
});

test('going back before the board opens drops the handed-off board (WebKit)', async ({ page }) => {
  await expectBackBeforeOpenDrops(page);
});
