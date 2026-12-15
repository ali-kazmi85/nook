const HEX_COLOR = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;

/** Hex color literals in `source`. Ignores HTML character references such as "&#123;". */
export function findHexLiterals(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(HEX_COLOR)) {
    const before = source[match.index - 1] ?? '';
    if (/[\w&]/.test(before)) continue;
    found.push(match[0]);
  }
  return found;
}
