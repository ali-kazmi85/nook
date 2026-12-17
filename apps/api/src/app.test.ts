import { healthResponseSchema } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { createApp } from './app';

describe('GET /api/health', () => {
  it('returns ok with the app version and environment', async () => {
    const res = await createApp({ version: 'abc1234', environment: 'preview' }).request(
      '/api/health',
    );

    expect(res.status).toBe(200);
    expect(healthResponseSchema.parse(await res.json())).toEqual({
      ok: true,
      version: 'abc1234',
      environment: 'preview',
    });
  });

  it('reports local when no environment is given', async () => {
    const res = await createApp({ version: 'dev' }).request('/api/health');

    expect(healthResponseSchema.parse(await res.json()).environment).toBe('local');
  });

  it('returns 404 for unknown routes', async () => {
    const res = await createApp({ version: 'dev' }).request('/api/nope');

    expect(res.status).toBe(404);
  });
});
