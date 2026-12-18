import { isIPv4, isIPv6 } from 'node:net';

/** The shared key for anything that isn't an IP address. */
export const UNKNOWN_CLIENT_KEY = 'unknown';

/**
 * The key every per-IP limit counts a client address under (ADR-007, #56). IPv4 is
 * the full address. IPv6 is its /64 prefix, since one subscriber usually holds a
 * whole /64, written `a:b:c:d::/64` in lowercase hex without leading zeros, so
 * every spelling of an address gives the same key. An IPv4-mapped IPv6 address is
 * that IPv4 address. Anything else shares one key, so varying junk can't open
 * separate buckets.
 */
export function rateLimitKey(address: string): string {
  const value = address.trim();
  if (isIPv4(value)) return value;
  if (!isIPv6(value)) return UNKNOWN_CLIENT_KEY;
  const groups = ipv6Groups(value.split('%')[0] ?? '');
  const [, , , , , , hi = 0, lo = 0] = groups;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}

/** The eight 16-bit groups of a valid IPv6 address without a zone id. */
function ipv6Groups(address: string): number[] {
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  let text = address;
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${address.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const parse = (part: string) => (part ? part.split(':').map((h) => parseInt(h, 16)) : []);
  const [head = '', tail] = text.split('::');
  const left = parse(head);
  if (tail === undefined) return left;
  const right = parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}
