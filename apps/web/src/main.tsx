// First: the CSP forbids eval, and zod checks for it as schemas are created.
import '@nook/shared/jitless';
import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '@/App';
import { ToastProvider } from '@/components/toaster';
import '@/styles/global.css';

const STYLEGUIDE_ENABLED = import.meta.env.DEV || import.meta.env.VITE_STYLEGUIDE === 'true';

// Dev-only route; the guard lets the production build drop the chunk entirely.
const StyleGuide = STYLEGUIDE_ENABLED
  ? lazy(() => import('@/styleguide/StyleGuide').then((m) => ({ default: m.StyleGuide })))
  : null;

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

const showStyleGuide = window.location.pathname === '/_styleguide';

createRoot(root).render(
  <StrictMode>
    <ToastProvider>
      {StyleGuide && showStyleGuide ? (
        <Suspense>
          <StyleGuide />
        </Suspense>
      ) : (
        <App />
      )}
    </ToastProvider>
  </StrictMode>,
);
