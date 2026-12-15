import { describe, expect, it } from 'vitest';
import { estimateSessionCommands, type SessionShape } from './quota';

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
