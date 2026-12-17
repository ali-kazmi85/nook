import { describe, expect, it } from 'vitest';
import { estimateBoardHour, estimateSessionCommands, type SessionShape } from './quota';

/** The T04 question: 4 people, 1 hour, cursors at 15 Hz. */
const worstCase: SessionShape = {
  participants: 4,
  minutes: 60,
  cursorHz: 15,
  activeShare: 1,
  docUpdatesPerMinute: 0,
  instances: 4,
  coalesceHz: null,
  rotateSeconds: 280,
  countDeliveries: false,
};

describe('estimateSessionCommands', () => {
  it('counts one PUBLISH per cursor message without coalescing', () => {
    const estimate = estimateSessionCommands(worstCase);

    expect(estimate.awarenessPublishes).toBe(4 * 15 * 3600);
    // 13 connections per participant per hour (3600 / 280, rounded up), SUBSCRIBE + UNSUBSCRIBE.
    expect(estimate.subscriptionCommands).toBe(4 * 13 * 2);
    expect(estimate.total).toBe(216_000 + 104);
    expect(estimate.sessionsPerFreeMonth).toBe(2);
  });

  it('caps awareness at the coalescing rate per instance', () => {
    const oneInstance = estimateSessionCommands({ ...worstCase, instances: 1, coalesceHz: 10 });
    const spread = estimateSessionCommands({ ...worstCase, instances: 4, coalesceHz: 10 });

    expect(oneInstance.awarenessPublishes).toBe(10 * 3600);
    expect(spread.awarenessPublishes).toBe(4 * 10 * 3600);
  });

  it('scales with the share of time cursors move and adds doc updates', () => {
    const estimate = estimateSessionCommands({
      ...worstCase,
      activeShare: 0.25,
      docUpdatesPerMinute: 30,
    });

    expect(estimate.awarenessPublishes).toBe(54_000);
    expect(estimate.docPublishes).toBe(4 * 30 * 60);
  });

  it('multiplies by subscribing instances when deliveries are billed', () => {
    const estimate = estimateSessionCommands({ ...worstCase, countDeliveries: true });

    expect(estimate.deliveries).toBe(216_000 * 4);
  });
});

/** #67: one 4-person board hour, 30 doc updates per person per minute. */
const board = { participants: 4, docUpdatesPerMinute: 30 };
/** 1/10 of the free month per 8 hours of use. */
const BUDGET_SHARE = 0.1;

describe('estimateBoardHour', () => {
  it('costs only probes and connections while one instance serves the board (#36)', () => {
    const estimate = estimateBoardHour({ ...board, instances: 1, activeShare: 1 });

    expect(estimate).toMatchObject({ presencePublishes: 0, docPublishes: 0, probes: 360 });
    // 4 participants × 13 connections an hour (280 s rotation) × 3 commands each.
    expect(estimate.connectionCommands).toBe(156);
    // At most SUBSCRIBE, hello and UNSUBSCRIBE per connection.
    expect(estimate.roomCommands).toBe(156);
    expect(estimate.total).toBe(672);
    expect(estimate.eightHourShare).toBeLessThan(BUDGET_SHARE);
  });

  it('caps presence at one PUBLISH per 100 ms per instance (#52)', () => {
    const always = estimateBoardHour({ ...board, instances: 2, activeShare: 1 });

    expect(always.presencePublishes).toBe(2 * 10 * 3600);
    expect(always.docPublishes).toBe(4 * 30 * 60);
    // A welcome from the other instance and a catch-up of updates and presence too.
    expect(always.roomCommands).toBe(52 * 6);
    expect(always.total).toBe(79_668);
  });

  it('publishes presence in each window where any of an instance’s participants changed', () => {
    // 2 participants per instance, each changing in 30% of windows plus a 15 s renewal.
    const changes = 0.3 + 0.7 * (0.1 / 15);
    const typical = estimateBoardHour({ ...board, instances: 2, activeShare: 0.3 });
    const idle = estimateBoardHour({ ...board, instances: 2, activeShare: 0 });

    expect(typical.presencePublishes).toBe(Math.round(2 * 10 * (1 - (1 - changes) ** 2) * 3600));
    expect(typical.total).toBe(44_857);
    expect(idle.presencePublishes).toBe(957);
    // Spread over instances, even idle cursors exceed the budget once doc updates flow.
    expect(idle.eightHourShare).toBeGreaterThan(BUDGET_SHARE);
    expect(typical.eightHourShare).toBeCloseTo(0.718, 3);
  });
});
