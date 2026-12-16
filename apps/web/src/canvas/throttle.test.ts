import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createThrottle } from './throttle';

describe('createThrottle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const clock = () => Date.now();

  it('runs the first value at once and the newest waiting one at the end of the interval', () => {
    const run = vi.fn();
    const throttle = createThrottle(run, 50, clock);
    throttle.schedule(1);
    throttle.schedule(2);
    throttle.schedule(3);
    expect(run.mock.calls).toEqual([[1]]);
    vi.advanceTimersByTime(49);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(run.mock.calls).toEqual([[1], [3]]);
  });

  it('runs at most 20 times a second under a stream of values', () => {
    const run = vi.fn();
    const throttle = createThrottle(run, 50, clock);
    for (let t = 0; t < 1000; t += 4) {
      throttle.schedule(t);
      vi.advanceTimersByTime(4);
    }
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(19);
    expect(run.mock.calls.length).toBeLessThanOrEqual(21);
  });

  it('flush runs a waiting value now, and cancel drops it', () => {
    const run = vi.fn();
    const throttle = createThrottle(run, 50, clock);
    throttle.schedule('a');
    throttle.schedule('b');
    throttle.flush();
    expect(run.mock.calls).toEqual([['a'], ['b']]);
    throttle.flush();
    expect(run).toHaveBeenCalledTimes(2);

    throttle.schedule('c');
    throttle.cancel();
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
