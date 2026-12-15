/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Set to "true" at build time to include the dev-only /_styleguide route in a production build (e2e). */
  readonly VITE_STYLEGUIDE?: string;
  /** Set to "true" at build time to expose `window.__nookTest` for Playwright (e2e only). */
  readonly VITE_TEST_HOOKS?: string;
}
