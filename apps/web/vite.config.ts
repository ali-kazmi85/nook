import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { bundleBudgetPlugin } from '../../scripts/bundle-budget.mjs';
import { SPA_PATHS, SPA_SECURITY_HEADERS } from '../../scripts/security-headers.mjs';
import { includesSyncGateway } from '../../scripts/vercel-output-plan.mjs';

const apiTarget = process.env.API_URL ?? 'http://localhost:3001';

/**
 * `vite preview` sends the production security headers on pages and assets (not on
 * the proxied API, which sets its own), so the e2e suite runs under the same CSP
 * (#24). Not in dev: Vite's dev server injects inline scripts and styles.
 */
function securityHeaders(): Plugin {
  const spa = new RegExp(SPA_PATHS);
  return {
    name: 'nook-security-headers',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (spa.test(new URL(req.url ?? '/', 'http://preview.invalid').pathname)) {
          for (const [name, value] of Object.entries(SPA_SECURITY_HEADERS)) {
            res.setHeader(name, value);
          }
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), securityHeaders(), bundleBudgetPlugin()],
  define: {
    // The client connects only where the deploy ships the gateway (ADR-003, #67).
    'import.meta.env.VITE_SYNC_GATEWAY': JSON.stringify(String(includesSyncGateway(process.env))),
  },
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true, ws: true },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true, ws: true },
    },
  },
});
