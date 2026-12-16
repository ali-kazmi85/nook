/**
 * Returns a function that hands back the previous array while a new one holds the same
 * items in the same order. Culling makes a new array on every camera change; keeping the
 * old one while the visible set is unchanged lets memoized renderers skip a pan frame.
 */
export function createListStabilizer<T>(): (next: readonly T[]) => readonly T[] {
  let last: readonly T[] = [];
  return (next) => {
    const same = next.length === last.length && next.every((item, index) => item === last[index]);
    if (same) return last;
    last = next;
    return next;
  };
}
