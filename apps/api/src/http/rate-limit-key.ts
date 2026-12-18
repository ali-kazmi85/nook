import { isIPv4, isIPv6 } from 'node:net';

/** The shared key for anything that isn't an IP address. */
export const UNKNOWN_CLIENT_KEY = 'unknown';

/** At most one `client_key_fallback` event per this long, per process. */
export const KEY_FALLBACK_LOG_INTERVAL_MS = 60_000;

/** The shape of an address the parser didn't take as is. Never the address itself. */
export type AddressShape = 'bracketed' | 'has-port' | 'other';

export interface KeyFallbackEvent {
  event: 'client_key_fallback';
  /** `port_stripped`: keyed by the address inside; `shared`: keyed `unknown`. */
  fallback: 'port_stripped' | 'shared';
  shape: AddressShape;
  length: number;
}

export interface RateLimitKeyOptions {
  log?: (event: KeyFallbackEvent) => void;
  now?: () => number;
}

const BRACKETED = /^\[([^\]]*)\](?::\d{1,5})?$/;
const IPV4_WITH_PORT = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/;

/**
 * Makes the function every per-IP limit keys a client address with (ADR-007, #56).
 * IPv4 is the full address. IPv6 is its /64 prefix, since one subscriber usually
 * holds a whole /64, written `a:b:c:d::/64` in lowercase hex without leading
 * zeros, so every spelling of an address gives the same key. An IPv4-mapped IPv6
 * address is that IPv4 address. An address with a port (`[v6]:port`, `v4:port`) or
 * in brackets is keyed by the address inside. Anything else shares one key, so
 * varying junk can't open separate buckets. Either fallback is logged, at most
 * once a minute and without the value, since a proxy changing its address format
 * would otherwise silently put every client in one bucket.
 */
export function createRateLimitKey({
  log = (event) => console.log(JSON.stringify(event)),
  now = Date.now,
}: RateLimitKeyOptions = {}): (address: string) => string {
  let lastLoggedAt = -Infinity;
  function report(fallback: KeyFallbackEvent['fallback'], shape: AddressShape, length: number) {
    const t = now();
    if (t - lastLoggedAt < KEY_FALLBACK_LOG_INTERVAL_MS) return;
    lastLoggedAt = t;
    log({ event: 'client_key_fallback', fallback, shape, length });
  }

  return (address) => {
    const value = address.trim();
    const key = keyOf(value);
    if (key !== null) return key;
    if (value === '' || value === UNKNOWN_CLIENT_KEY) return UNKNOWN_CLIENT_KEY;
    const inner = BRACKETED.exec(value)?.[1] ?? IPV4_WITH_PORT.exec(value)?.[1];
    const shape: AddressShape = value.startsWith('[')
      ? 'bracketed'
      : IPV4_WITH_PORT.test(value)
        ? 'has-port'
        : 'other';
    const stripped = inner === undefined ? null : keyOf(inner);
    report(stripped === null ? 'shared' : 'port_stripped', shape, value.length);
    return stripped ?? UNKNOWN_CLIENT_KEY;
  };
}

/** The process-wide key function, logging to stdout. */
export const rateLimitKey = createRateLimitKey();

/** The key of a bare IP address, or null if `value` isn't one. */
function keyOf(value: string): string | null {
  if (isIPv4(value)) return value;
  if (!isIPv6(value)) return null;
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
