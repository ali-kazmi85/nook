import type { Page } from '@playwright/test';

/** The Tools rail: it appears in the render that makes the board interactive. */
export const RAIL = '[role="toolbar"][aria-label="Tools"]';

type HoldWindow = Window & { __nookHoldWhen?: string | null };

/**
 * Holds back React's deferred work for `ms` from the moment an element matching
 * `selector` is in the DOM, the way a loaded CI runner can (issues 233 and 261).
 * React's scheduler runs renders and passive effects from MessagePort messages; once a
 * match appears (seen by a MutationObserver, so still in the task that committed it),
 * every such message is handled only when the hold ends. The render that made the match
 * is then on screen well before its `useEffect`s run, so a test's key press lands in
 * that gap. The page runs at normal speed until then. Call before the page loads; with
 * `selector` null, nothing is held until `holdReactWorkOnceShown` arms it.
 */
export async function holdReactWorkWhen(page: Page, selector: string | null, ms = 1500) {
  await page.addInitScript(
    ({ first, hold }) => {
      const win = window as HoldWindow;
      win.__nookHoldWhen = first;
      let holdUntil = 0;
      const observer = new MutationObserver(() => {
        const wanted = win.__nookHoldWhen;
        if (!wanted || !document.querySelector(wanted)) return;
        holdUntil = performance.now() + hold;
        win.__nookHoldWhen = null;
      });
      observer.observe(document, { childList: true, subtree: true, attributes: true });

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
    },
    { first: selector, hold: ms },
  );
}

/** `holdReactWorkWhen` from the render that shows the Tools rail (issue 233). */
export const holdReactWorkWhenRailShows = (page: Page, ms = 1500) =>
  holdReactWorkWhen(page, RAIL, ms);

/**
 * Arms a page set up by `holdReactWorkWhen`: React's work is held from the next time an
 * element matching `selector` is in the DOM (a match there now arms it at once, on the
 * next mutation).
 */
export const holdReactWorkOnceShown = (page: Page, selector: string) =>
  page.evaluate((wanted) => {
    (window as HoldWindow).__nookHoldWhen = wanted;
  }, selector);
