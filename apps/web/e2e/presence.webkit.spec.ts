import { test } from '@playwright/test';
import { expectCursorsBothWays, expectRemoteSelection } from './presenceBoard';

/** Live cursors (#21) in WebKit, whose pointer events differ from Chromium's. */

test('the pointer is shared over the canvas, and others’ cursors follow the view (WebKit)', async ({
  page,
}) => {
  await expectCursorsBothWays(page);
});

test('others’ selections are outlined and their text edits tagged, following the view (WebKit)', async ({
  page,
}) => {
  await expectRemoteSelection(page);
});
