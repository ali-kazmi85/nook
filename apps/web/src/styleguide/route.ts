import { lazy } from 'react';
import { loadChunk } from '@/chunkReload';

/**
 * The dev-only style guide (#2, #34): in dev, and in builds made with
 * `VITE_STYLEGUIDE=true` (the e2e suite). The flag and the lazy import share this module
 * so the production build drops the route and the chunk; Rolldown only removes the
 * `import()` when its condition is a constant of the same module.
 */
export const STYLEGUIDE_ENABLED = import.meta.env.DEV || import.meta.env.VITE_STYLEGUIDE === 'true';

export const StyleGuidePage = STYLEGUIDE_ENABLED
  ? lazy(() => loadChunk(() => import('./StyleGuide')).then((m) => ({ default: m.StyleGuide })))
  : null;
