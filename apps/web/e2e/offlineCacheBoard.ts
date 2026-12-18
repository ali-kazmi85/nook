import { expect, test, type Browser, type Page } from '@playwright/test';
import { boardObjects, boardPersisted } from './boardState';
import { canCreateBoards, createBoard, NO_DB_REASON } from './database';
import { boardCacheName } from '../src/board/cacheName';

/**
 * The board's IndexedDB cache failing (#68), against the real gateway with two
 * participants: whatever the cache does, Alice keeps editing, her edits reach Bob, the
 * status stays truthful, she's told once, and a reload recovers the board from the
 * server. Shared by the Chromium and WebKit specs.
 */

type Failure =
  | 'quota'
  | 'closed'
  | 'deleted'
  | 'upgraded'
  | 'transaction-throws'
  | 'getter-throws'
  | 'open-fails'
  | 'load-fails';

/** Failures that happen while Alice is already editing; the others hit the cache at load. */
const MID_SESSION: readonly Failure[] = [
  'quota',
  'closed',
  'deleted',
  'upgraded',
  'transaction-throws',
];

const FAILURES: Record<Failure, string> = {
  quota: 'a write is refused because the quota is full',
  closed: 'the browser closes the connection',
  deleted: 'another tab deletes the database',
  upgraded: 'another tab upgrades the database',
  'transaction-throws': 'starting a write throws while typing',
  'getter-throws': 'reading indexedDB throws (an opaque origin)',
  'open-fails': 'the database fails to open',
  'load-fails': 'loading from the cache fails',
};

type ProbeWindow = Window & {
  __errors: string[];
  __cacheConnections: IDBDatabase[];
  __failCache?: string;
};

const board = (page: Page) => page.getByRole('main', { name: 'Board' });
const pill = (page: Page) => page.getByRole('banner').getByRole('status');
const notice = (page: Page) =>
  page
    .getByRole('region', { name: 'Notifications' })
    .getByRole('status')
    .filter({ hasText: /^Offline copy unavailable\. Your changes still sync/ });
const texts = async (page: Page) =>
  (await boardObjects(page)).map((o) => ('text' in o ? o.text : o.type)).sort();

/**
 * Opens the board in a new context. The page records every uncaught error and
 * unhandled rejection, keeps the board cache's connections, and fails the cache as
 * `__failCache` says: from the start for `getter-throws`, `open-fails` and `load-fails`,
 * otherwise once
 * a test sets it.
 */
async function join(browser: Browser, slug: string, failAtLoad?: Failure) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.addInitScript((failure) => {
    sessionStorage.setItem('nook:display-name', 'Ali');
    const probe = window as unknown as ProbeWindow;
    probe.__errors = [];
    probe.__cacheConnections = [];
    probe.__failCache = failure;
    window.addEventListener('error', (event) => probe.__errors.push(`error: ${event.message}`));
    window.addEventListener('unhandledrejection', (event) =>
      probe.__errors.push(`unhandled rejection: ${String(event.reason)}`),
    );
    const isBoard = (name: string) => name.startsWith('nook:board:');

    if (failure === 'getter-throws') {
      // What Chrome does in an opaque origin (a sandboxed iframe, a data: URL).
      Object.defineProperty(window, 'indexedDB', {
        configurable: true,
        get() {
          throw new DOMException('The operation is insecure.', 'SecurityError');
        },
      });
    }

    const realOpen = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function open(this: IDBFactory, name: string, version?: number) {
      if (isBoard(name) && probe.__failCache === 'open-fails') {
        throw new DOMException(
          'The user denied permission to access the database.',
          'SecurityError',
        );
      }
      const request = realOpen.call(this, name, version);
      if (isBoard(name)) {
        request.addEventListener('success', () => probe.__cacheConnections.push(request.result));
      }
      return request;
    };

    const realGetAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function getAll(this: IDBObjectStore, ...args) {
      const request = realGetAll.apply(this, args);
      if (probe.__failCache === 'load-fails') this.transaction.abort();
      return request;
    };

    const realCommit = IDBTransaction.prototype.commit;
    IDBTransaction.prototype.commit = function commit(this: IDBTransaction) {
      if (probe.__failCache !== 'quota') return realCommit.call(this);
      // How Chromium reports a full quota: the write's transaction aborts with it at commit.
      Object.defineProperty(this, 'error', {
        get: () => new DOMException('The quota has been exceeded.', 'QuotaExceededError'),
      });
      this.abort();
    };

    const realTransaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function transaction(
      this: IDBDatabase,
      ...args: Parameters<IDBDatabase['transaction']>
    ) {
      if (probe.__failCache === 'transaction-throws' && isBoard(this.name)) {
        throw new DOMException('The database connection is closing.', 'InvalidStateError');
      }
      return realTransaction.apply(this, args);
    };
  }, failAtLoad);
  await page.goto(`/b/${slug}`);
  await expect(board(page)).toBeVisible();
  return page;
}

/** Places a sticky note with the tool rail and types `text` into it, key by key. */
async function addNote(page: Page, x: number, y: number, text: string) {
  await page
    .getByRole('toolbar', { name: 'Tools' })
    .getByRole('button', { name: 'Sticky note', exact: true })
    .click();
  const box = await board(page).boundingBox();
  if (!box) throw new Error('board not visible');
  await page.mouse.click(box.x + x, box.y + y);
  const editor = page.getByRole('textbox', { name: 'Note text' });
  await expect(editor).toBeFocused();
  await editor.pressSequentially(text);
  await page.keyboard.press('Escape');
}

/** Fails Alice's cache while the board is open. */
async function failCache(alice: Page, slug: string, failure: Failure) {
  if (failure === 'deleted' || failure === 'upgraded') {
    // Another tab of Alice's, on a page without the board.
    const other = await alice.context().newPage();
    await other.goto('/');
    const outcome = await other.evaluate(
      ({ name, upgrade }) =>
        new Promise<string>((resolve) => {
          const request = upgrade ? indexedDB.open(name, 99) : indexedDB.deleteDatabase(name);
          request.onblocked = () => resolve('blocked');
          request.onerror = () => resolve(`error: ${String(request.error)}`);
          request.onsuccess = () => {
            if (upgrade) (request.result as IDBDatabase).close();
            resolve('done');
          };
        }),
      { name: boardCacheName(slug), upgrade: failure === 'upgraded' },
    );
    // Alice's tab let go of the database at once.
    expect(outcome).toBe('done');
    await other.close();
    return;
  }
  await alice.evaluate((mode) => {
    const probe = window as unknown as ProbeWindow;
    if (mode === 'closed') {
      // What the browser does to a connection it closes (storage cleared, an idle Safari tab).
      for (const db of probe.__cacheConnections) {
        db.close();
        db.dispatchEvent(new Event('close'));
      }
    } else {
      probe.__failCache = mode;
    }
  }, failure);
}

/** One test per failure, one at a time: each opens several sockets to the real gateway. */
export function describeCacheFailures(): void {
  test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);
  test.describe.configure({ mode: 'default' });
  for (const [failure, label] of Object.entries(FAILURES) as [Failure, string][]) {
    test(`editing and sync carry on when ${label}`, async ({ browser }) => {
      const midSession = MID_SESSION.includes(failure);
      const slug = await createBoard();
      const bob = await join(browser, slug);
      await expect(pill(bob)).toHaveText('Live');
      await addNote(bob, 300, 200, 'from bob');

      const alice = await join(browser, slug, midSession ? undefined : failure);
      const pageErrors: string[] = [];
      alice.on('pageerror', (error) => pageErrors.push(error.message));
      // The server's board arrives whatever the cache did.
      await expect(pill(alice)).toHaveText('Live');
      await expect.poll(() => texts(alice)).toEqual(['from bob']);

      if (midSession) {
        await addNote(alice, 600, 200, 'before');
        // The cache worked until now.
        await boardPersisted(alice);
        await expect(notice(alice)).toHaveCount(0);
        await failCache(alice, slug, failure);
      }
      await addNote(alice, 300, 500, 'after the cache failed');
      await addNote(alice, 600, 500, 'and again');

      const expected = [
        'after the cache failed',
        'and again',
        ...(midSession ? ['before'] : []),
        'from bob',
      ].sort();
      await expect.poll(() => texts(bob)).toEqual(expected);
      expect(await texts(alice)).toEqual(expected);
      await expect(notice(alice)).toHaveCount(1);
      await expect(pill(alice)).toHaveText('Live');
      expect(await alice.evaluate(() => (window as unknown as ProbeWindow).__errors)).toEqual([]);
      expect(pageErrors).toEqual([]);

      await alice.reload();
      await expect(pill(alice)).toHaveText('Live');
      await expect.poll(() => texts(alice)).toEqual(expected);
      expect(await alice.evaluate(() => (window as unknown as ProbeWindow).__errors)).toEqual([]);
      await Promise.all([alice.context().close(), bob.context().close()]);
    });
  }
}
