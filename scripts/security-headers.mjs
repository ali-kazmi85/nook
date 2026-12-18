// Security headers of the web app's pages and assets (PRD 5.4, #24). One list, used by
// the production build output (`vercel-output-plan.mjs`) and by `vite preview`, which
// the e2e suite runs against. The API sets its own, stricter headers (`apps/api/src/app.ts`).

/**
 * The SPA loads only its own scripts, styles, fonts and images, and talks only to its
 * own origin: the REST API and the sync gateway (`wss://` on the same host) are both
 * under `/api`. Fonts and images may be `data:` URIs, which Vite inlines for small
 * assets. Nothing may frame the app, and board names in URLs never leak through Referer.
 * @type {Readonly<Record<string, string>>}
 */
export const SPA_SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
});

/**
 * Paths that get {@link SPA_SECURITY_HEADERS}: everything but the API, whose
 * functions send their own headers.
 */
export const SPA_PATHS = '^/(?!api(?:/|$)).*$';
