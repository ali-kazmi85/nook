import type { Page } from '@playwright/test';

/**
 * Makes React run its deferred work late, the way a loaded CI runner can (issue 233): every
 * MessagePort message, which React's scheduler posts to run renders and passive
 * effects, is delivered `ms` later. A render the board's data triggers is then on
 * screen well before its `useEffect`s run, so a test can press a key or the mouse in
 * that gap. Call before the page loads.
 */
export async function deferReactWork(page: Page, ms = 300) {
  await page.addInitScript((delay) => {
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (this: MessagePort, ...args: unknown[]) {
      setTimeout(() => Reflect.apply(post, this, args), delay);
    };
  }, ms);
}
