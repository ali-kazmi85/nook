import { test } from '@playwright/test';
import { canCreateBoards, NO_DB_REASON } from './database';
import { expectBoardRunsUnderCsp } from './securityBoard';

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);

test('a board works under the CSP: Live over the WebSocket, with no violations (WebKit)', async ({
  page,
}) => {
  await expectBoardRunsUnderCsp(page);
});
