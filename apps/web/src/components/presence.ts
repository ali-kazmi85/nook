/** Single uppercase initial for an avatar. Falls back to "?" for blank names. */
export function initialFor(name: string): string {
  const [first] = Array.from(name.trim());
  return first ? first.toLocaleUpperCase() : '?';
}

/** "Just you so far" when alone, otherwise "N here". */
export function presenceLabel(count: number): string {
  return count <= 1 ? 'Just you so far' : `${count} here`;
}
