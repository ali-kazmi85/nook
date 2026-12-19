import type { Page } from '@playwright/test';

/**
 * Holds back React's deferred work for `ms` from the moment the Tools rail appears, the
 * way a loaded CI runner can (issue 233). React's scheduler runs renders and passive
 * effects from MessagePort messages; once the rail is in the DOM (seen by a
 * MutationObserver, so still in the task that committed it), every such message is
 * handled only when the hold ends. The render that shows the rail is then on screen
 * well before its `useEffect`s run, so a test's key press lands in that gap. The page
 * loads at normal speed until then. Call before the page loads.
 */
export async function holdReactWorkWhenRailShows(page: Page, ms = 1500) {
  await page.addInitScript((hold) => {
    let holdUntil = 0;
    const railShown = () => document.querySelector('[role="toolbar"][aria-label="Tools"]');
    const observer = new MutationObserver(() => {
      if (!railShown()) return;
      holdUntil = performance.now() + hold;
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });

    const onmessage = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
    if (!onmessage?.set) throw new Error('MessagePort.onmessage is not a setter');
    const set = onmessage.set;
    Object.defineProperty(MessagePort.prototype, 'onmessage', {
      ...onmessage,
      set(this: MessagePort, handler: ((event: MessageEvent) => void) | null) {
        if (!handler) return set.call(this, handler);
        set.call(this, (event: MessageEvent) => {
          const wait = holdUntil - performance.now();
          if (wait > 0) setTimeout(() => handler.call(this, event), wait);
          else handler.call(this, event);
        });
      },
    });
  }, ms);
}
