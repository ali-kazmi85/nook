import { describe, expect, it } from 'vitest';
import { reconnectDelay, RECONNECT_MAX_MS } from './backoff';

describe('reconnectDelay', () => {
  it('doubles with each failed attempt', () => {
    const top = (failures: number) => reconnectDelay(failures, () => 1);
    expect([0, 1, 2, 3].map(top)).toEqual([500, 1_000, 2_000, 4_000]);
  });

  it('never waits longer than 10 s', () => {
    expect(reconnectDelay(5, () => 1)).toBe(RECONNECT_MAX_MS);
    expect(reconnectDelay(50, () => 1)).toBe(RECONNECT_MAX_MS);
  });

  it('jitters between half and all of the step', () => {
    expect(reconnectDelay(2, () => 0)).toBe(1_000);
    expect(reconnectDelay(2, () => 0.5)).toBe(1_500);
    expect(reconnectDelay(10, () => 0)).toBe(RECONNECT_MAX_MS / 2);
  });
});
