import { test } from '@playwright/test';
import { expectCursorsBothWays, expectRemoteSelection } from './presenceBoard';

/** Live cursors (#21) with a stub gateway; three real browsers are in realtime.spec.ts. */

test('the pointer is shared over the canvas, and others’ cursors follow the view', async ({
  page,
}) => {
  await expectCursorsBothWays(page);
});

test('others’ selections are outlined and their text edits tagged, following the view', async ({
  page,
}) => {
  await expectRemoteSelection(page);
});
