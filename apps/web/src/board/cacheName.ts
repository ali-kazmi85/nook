/** IndexedDB database holding this browser's copy of a board. */
export function boardCacheName(slug: string): string {
  return `nook:board:${slug}`;
}
