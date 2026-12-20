import { test } from '@playwright/test';
import {
  expectEscapeAtMount,
  expectFitAfterResize,
  expectFitAtOpen,
  expectSelectAllAtOpen,
  expectSpacePanAtMount,
  expectUndoKeyAtOpen,
} from './lateShortcutsBoard';

/** Board shortcuts pressed before React's passive effects run (issue 261), in WebKit. */

test('undo takes ⌘Z the moment the rail shows, even when effects run late (WebKit)', async ({
  page,
}) => {
  await expectUndoKeyAtOpen(page);
});

test('select all works the moment the rail shows, even when effects run late (WebKit)', async ({
  page,
}) => {
  await expectSelectAllAtOpen(page);
});

test('zoom to fit works the moment the rail shows, even when effects run late (WebKit)', async ({
  page,
}) => {
  await expectFitAtOpen(page);
});

test('zoom to fit right after a resize fits the new size, even when effects run late (WebKit)', async ({
  page,
}) => {
  await expectFitAfterResize(page);
});

test('Escape hands focus to the board the moment it mounts (WebKit)', async ({ page }) => {
  await expectEscapeAtMount(page);
});

test('Space pans the moment the board mounts (WebKit)', async ({ page }) => {
  await expectSpacePanAtMount(page);
});
