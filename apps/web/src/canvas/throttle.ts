/**
 * Calls `run` with the latest scheduled value at most once per `interval` ms. The first
 * value runs at once; later ones within the interval wait for its end, and only the
 * newest waiting value runs. `flush` runs a waiting value now; `cancel` drops it.
 */
export interface Throttle<T> {
  schedule(value: T): void;
  flush(): void;
  cancel(): void;
}

export function createThrottle<T>(
  run: (value: T) => void,
  interval: number,
  now: () => number = () => performance.now(),
): Throttle<T> {
  let last = -Infinity;
  let pending: { value: T } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function fire() {
    clearTimer();
    if (!pending) return;
    const { value } = pending;
    pending = null;
    last = now();
    run(value);
  }

  return {
    schedule(value) {
      pending = { value };
      if (timer !== null) return;
      const wait = last + interval - now();
      if (wait <= 0) fire();
      else timer = setTimeout(fire, wait);
    },
    flush: fire,
    cancel() {
      clearTimer();
      pending = null;
    },
  };
}
