import { test } from '@playwright/test';
import { expectUndoMoveAndResize, expectUndoPastAbandonedText } from './undoBoard';

/**
 * Undo and redo (#17) in WebKit: ⌘Z / ⇧⌘Z through Safari's key events, and a rail click
 * while editing, where Safari doesn't focus buttons on click.
 */

test('a move and a resize undo and redo from the keyboard (WebKit)', async ({ page }) => {
  await expectUndoMoveAndResize(page);
});

test('the rail’s Undo, clicked while an empty text box is open, skips past it (WebKit)', async ({
  page,
}) => {
  await expectUndoPastAbandonedText(page);
});
