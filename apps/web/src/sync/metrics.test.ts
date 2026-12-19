import {
  clientMetricsSchema,
  MAX_METRIC_MS,
  MAX_SYNC_SAMPLES,
  type ClientMetrics,
} from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { createMetricsReporter, landedOnBoard } from './metrics';

function setup({ openedOnBoard = true, now = 1_500 } = {}) {
  const sent: ClientMetrics[] = [];
  const page = { hidden: null as (() => void) | null, watches: 0, stops: 0 };
  const reporter = createMetricsReporter({
    send: (metrics) => sent.push(clientMetricsSchema.parse(metrics)),
    now: () => now,
    openedOnBoard: () => openedOnBoard,
    onPageHidden: (flush) => {
      page.watches += 1;
      page.hidden = flush;
      return () => {
        page.stops += 1;
        page.hidden = null;
      };
    },
  });
  return { reporter, sent, page };
}

describe('createMetricsReporter', () => {
  it('sends the first sync at once, with the load time for a tab opened on the board', () => {
    const { reporter, sent } = setup({ now: 1_234.6 });
    reporter.synced({ ms: 180.4, reconnect: false });
    expect(sent).toEqual([{ loadMs: 1235, syncMs: [180], reconnects: 0 }]);
  });

  it('leaves the load time out for a board reached from another page', () => {
    const { reporter, sent } = setup({ openedOnBoard: false });
    reporter.synced({ ms: 90, reconnect: false });
    expect(sent).toEqual([{ syncMs: [90], reconnects: 0 }]);
  });

  it('batches later syncs until the page is hidden, counting the reconnects', () => {
    const { reporter, sent, page } = setup();
    const detach = reporter.attach();
    reporter.synced({ ms: 100, reconnect: false });
    reporter.synced({ ms: 210, reconnect: true });
    // Another board opened in the same tab: its first sync is no reconnect.
    reporter.synced({ ms: 60, reconnect: false });
    reporter.synced({ ms: 75, reconnect: true });
    expect(sent).toHaveLength(1);

    page.hidden?.();
    expect(sent.slice(1)).toEqual([{ syncMs: [210, 60, 75], reconnects: 2 }]);
    // Nothing new: hiding again sends nothing.
    page.hidden?.();
    expect(sent).toHaveLength(2);
    detach();
    expect(sent).toHaveLength(2);
  });

  it('sends as soon as a batch holds the most samples a beacon takes', () => {
    const { reporter, sent } = setup();
    reporter.synced({ ms: 1, reconnect: false });
    for (let i = 0; i < MAX_SYNC_SAMPLES; i++) reporter.synced({ ms: i, reconnect: true });
    expect(sent).toHaveLength(2);
    expect(sent[1]?.syncMs).toHaveLength(MAX_SYNC_SAMPLES);
    expect(sent[1]?.reconnects).toBe(MAX_SYNC_SAMPLES);
  });

  it('clamps durations to what the API takes', () => {
    const { reporter, sent } = setup({ now: MAX_METRIC_MS * 2 });
    reporter.synced({ ms: -3, reconnect: false });
    reporter.synced({ ms: MAX_METRIC_MS + 50, reconnect: true });
    reporter.flush();
    expect(sent).toEqual([
      { loadMs: MAX_METRIC_MS, syncMs: [0], reconnects: 0 },
      { syncMs: [MAX_METRIC_MS], reconnects: 1 },
    ]);
  });

  it('a first sync that is a reconnect (a handed-over doc) waits for the batch', () => {
    const { reporter, sent } = setup();
    reporter.synced({ ms: 40, reconnect: true });
    expect(sent).toEqual([]);
    reporter.flush();
    expect(sent).toEqual([{ syncMs: [40], reconnects: 1 }]);
  });

  it('watches the page once for every board attached, and flushes when the last detaches', () => {
    const { reporter, sent, page } = setup();
    const first = reporter.attach();
    const second = reporter.attach();
    expect(page.watches).toBe(1);
    reporter.synced({ ms: 10, reconnect: false });
    reporter.synced({ ms: 20, reconnect: true });

    first();
    first();
    expect(page.stops).toBe(0);
    expect(sent).toHaveLength(1);
    second();
    expect(page.stops).toBe(1);
    expect(page.hidden).toBeNull();
    expect(sent.slice(1)).toEqual([{ syncMs: [20], reconnects: 1 }]);

    reporter.attach();
    expect(page.watches).toBe(2);
  });
});

describe('landedOnBoard', () => {
  it.each([
    ['/b/team-retro', '/b/team-retro'],
    ['/b/team-retro/', '/b/team-retro'],
    // Hand-typed links the app replaces with the canonical path.
    ['/b/Team%20Retro', '/b/team-retro'],
    ['/b/RETRO', '/b/retro'],
    ['/b/%20%20Retro%20', '/b/retro'],
    ['/b/caf%C3%A9', '/b/caf%C3%A9'],
  ])('counts a page opened on %s and showing %s', (landed, current) => {
    expect(landedOnBoard(landed, current)).toBe(true);
  });

  it.each([
    ['/', '/b/retro'],
    ['/b/other', '/b/retro'],
    ['/b/RETRO', '/b/retro-2'],
    ['/b/%E0%A4%A', '/b/retro'],
    ['/b/retro', '/'],
    ['/elsewhere', '/b/retro'],
    ['/_styleguide', '/_styleguide'],
    ['/_styleguide', '/b/retro'],
  ])('does not count a page opened on %s and showing %s', (landed, current) => {
    expect(landedOnBoard(landed, current)).toBe(false);
  });
});
