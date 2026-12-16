/**
 * The toolbar item a key moves focus to (WAI-ARIA toolbar pattern): either axis's
 * arrows step and wrap, Home/End jump to the ends. Null for keys the toolbar doesn't handle.
 */
export function rovingTarget(key: string, current: number, count: number): number | null {
  if (count === 0) return null;
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return (current + 1) % count;
    case 'ArrowUp':
    case 'ArrowLeft':
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}
