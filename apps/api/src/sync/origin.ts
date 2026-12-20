import type { IncomingHttpHeaders } from 'node:http';

/**
 * Which browser origins may open a socket or call the boards API (ADR-013, #149,
 * #227), besides the host the request was sent to, which is always allowed.
 */
export interface OriginPolicy {
  /** Exact origins (`scheme://host[:port]`, canonical form) also allowed. */
  allowed: ReadonlySet<string>;
  /** Also allow `localhost`, `127.0.0.0/8` and `[::1]` on any port (only off Vercel). */
  allowLoopback: boolean;
}

/** Only the host the request was sent to. */
export const SAME_ORIGIN_ONLY: OriginPolicy = { allowed: new Set(), allowLoopback: false };

/** The longest hostname a refusal logs; DNS names are at most 253 characters. */
export const MAX_LOGGED_HOST = 253;

export type OriginRefusal =
  | { reason: 'null' | 'malformed' | 'cross_site' }
  | { reason: 'not_allowed'; scheme: 'http' | 'https'; host: string }
  | { reason: 'not_allowed'; scheme: 'other' };

/** Variables whose value is a bare hostname, served over https (Vercel system env). */
export const VERCEL_HOST_VARIABLES = [
  'VERCEL_URL',
  'VERCEL_BRANCH_URL',
  'VERCEL_PROJECT_PRODUCTION_URL',
] as const;

export const ALLOWED_ORIGINS_VARIABLE = 'SYNC_ALLOWED_ORIGINS';

export type InvalidOriginReason = 'unparsable' | 'scheme' | 'wildcard' | 'not_origin';

export interface InvalidOriginEvent {
  event: 'sync_origins_invalid';
  variable: string;
  /** The entry's position in the variable's comma-separated list, from 0. */
  index: number;
  reason: InvalidOriginReason;
}

export interface OriginsEvent {
  event: 'sync_origins';
  allowed: string[];
  loopback: boolean;
}

function isHttp(protocol: string): boolean {
  return protocol === 'http:' || protocol === 'https:';
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/** The origin of a request sent to `host` over `protocol`, or null for a host that isn't one. */
function originOfHost(protocol: string, host: string | undefined): string | null {
  if (!host) return null;
  let url: URL;
  try {
    url = new URL(`${protocol}//${host}`);
  } catch {
    return null;
  }
  // Anything but a host and port (a path, credentials, a query) would show up here.
  return url.href === `${url.origin}/` ? url.origin : null;
}

/**
 * The scheme the request arrived over: behind a trusted proxy, its first
 * `X-Forwarded-Proto` (null when that's missing or not http(s), so only the allow-list
 * can admit); otherwise plain http, all the Node server speaks.
 */
function requestProtocol(headers: IncomingHttpHeaders, trustProxy: boolean): string | null {
  if (!trustProxy) return 'http:';
  const proto = `${firstValue(headers['x-forwarded-proto'])?.toLowerCase()}:`;
  return isHttp(proto) ? proto : null;
}

/** `Sec-Fetch-Site` values a browser sends for a request that no other site started. */
const OWN_FETCH_SITES = new Set(['same-origin', 'none']);

function firstValue(header: string | string[] | undefined): string | undefined {
  return (Array.isArray(header) ? header[0] : header)?.split(',')[0]?.trim();
}

/**
 * Checks a request's `Origin` (ADR-013): null when it may go ahead, otherwise why not.
 * The gateway checks upgrades with it, the boards API every request (#227).
 * No `Origin` passes unless `Sec-Fetch-Site` is present and says another site started
 * the request: browsers send `Origin` on every WebSocket handshake and every request
 * but a GET or HEAD, so without one it's a non-browser client, which could send any
 * value anyway, a same-origin GET, or another site's link, image or script, which only
 * `Sec-Fetch-Site` gives away (`same-site`, `cross-site`). A present header
 * must be one canonical http(s) origin, as browsers send it, naming the request's own
 * host (`Host`, or `X-Forwarded-Host` behind a trusted proxy) over the scheme it arrived
 * over (`requestProtocol`), an allowed origin, or a loopback host when the policy allows
 * those.
 */
export function refuseOrigin(
  headers: IncomingHttpHeaders,
  policy: OriginPolicy,
  trustProxy: boolean,
): OriginRefusal | null {
  const origin = headers.origin;
  if (origin === undefined) {
    const site = headers['sec-fetch-site'];
    return site === undefined || OWN_FETCH_SITES.has(site) ? null : { reason: 'cross_site' };
  }
  if (origin === 'null') return { reason: 'null' };
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return { reason: 'malformed' };
  }
  if (!isHttp(url.protocol)) return { reason: 'not_allowed', scheme: 'other' };
  if (url.origin !== origin) return { reason: 'malformed' };
  if (policy.allowed.has(origin)) return null;
  if (policy.allowLoopback && isLoopback(url.hostname)) return null;
  if (url.protocol === requestProtocol(headers, trustProxy)) {
    const hosts = [headers.host, trustProxy ? firstValue(headers['x-forwarded-host']) : undefined];
    if (hosts.some((host) => originOfHost(url.protocol, host) === origin)) return null;
  }
  return {
    reason: 'not_allowed',
    scheme: url.protocol === 'https:' ? 'https' : 'http',
    host: url.hostname.slice(0, MAX_LOGGED_HOST),
  };
}

/** An allow-list entry as its canonical origin, or why it isn't one. */
export function parseAllowedOrigin(
  entry: string,
): { origin: string } | { reason: InvalidOriginReason } {
  if (entry.includes('*')) return { reason: 'wildcard' };
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return { reason: 'unparsable' };
  }
  if (!isHttp(url.protocol)) return { reason: 'scheme' };
  if (url.href !== `${url.origin}/`) return { reason: 'not_origin' };
  return { origin: url.origin };
}

/**
 * The origin policy for this process (ADR-013): `SYNC_ALLOWED_ORIGINS` (comma-separated
 * exact origins), the https origins of the deployment's own Vercel hostnames, and,
 * off Vercel, loopback hosts, since the local Vite proxies rewrite `Host` to the API's
 * address. An entry that isn't a plain http(s) origin is skipped and logged without its
 * value; the rest still apply.
 */
export function originPolicyFromEnv(
  env: NodeJS.ProcessEnv,
  log: (event: InvalidOriginEvent | OriginsEvent) => void = (event) =>
    console.log(JSON.stringify(event)),
): OriginPolicy {
  const allowed = new Set<string>();
  const add = (variable: string, index: number, entry: string) => {
    const parsed = parseAllowedOrigin(entry);
    if ('origin' in parsed) allowed.add(parsed.origin);
    else log({ event: 'sync_origins_invalid', variable, index, reason: parsed.reason });
  };
  (env[ALLOWED_ORIGINS_VARIABLE] ?? '').split(',').forEach((raw, index) => {
    const entry = raw.trim();
    if (entry) add(ALLOWED_ORIGINS_VARIABLE, index, entry);
  });
  for (const variable of VERCEL_HOST_VARIABLES) {
    const host = env[variable]?.trim();
    if (host) add(variable, 0, `https://${host}`);
  }
  const policy = { allowed, allowLoopback: !env.VERCEL };
  log({ event: 'sync_origins', allowed: [...allowed], loopback: policy.allowLoopback });
  return policy;
}
