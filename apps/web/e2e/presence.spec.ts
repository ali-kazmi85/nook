import { test } from '@playwright/test';
import {
  expectCursorsBothWays,
  expectRemoteSelection,
  expectTurnedOutlines,
} from './presenceBoard';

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

test('others’ outlines turn with a note and wrap an arrow’s points; the editing tag stays above the note at any angle', async ({
  page,
}) => {
  await expectTurnedOutlines(page);
});
