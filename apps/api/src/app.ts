import { Hono } from 'hono';
import type { HealthResponse } from '@nook/shared';

export interface AppOptions {
  version: string;
}

export function createApp({ version }: AppOptions) {
  const app = new Hono().basePath('/api');

  app.get('/health', (c) => c.json({ ok: true, version } satisfies HealthResponse));

  return app;
}
