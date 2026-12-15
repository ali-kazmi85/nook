import { describe, expect, it } from 'vitest';
import { outputPlan } from './vercel-output-plan.mjs';

const names = (env: NodeJS.ProcessEnv) => outputPlan(env).functions.map((f) => f.name);
const routes = (env: NodeJS.ProcessEnv) => outputPlan(env).routes.map((r) => r.src ?? r.handle);

describe('Vercel build output plan', () => {
  it('leaves the WebSocket gateway and its route out of production', () => {
    const env = { VERCEL_ENV: 'production' };

    expect(names(env)).toEqual(['api']);
    expect(routes(env)).toEqual(['filesystem', '^/api(?:/.*)?$', '^/(.*)$']);
  });

  it('ships the gateway to previews and local builds, routed before the REST catch-all', () => {
    for (const env of [{ VERCEL_ENV: 'preview' }, { VERCEL_ENV: 'development' }, {}]) {
      expect(names(env)).toEqual(['api', 'api/sync']);
      expect(routes(env)).toEqual([
        'filesystem',
        '^/api/sync/[^/]+/?$',
        '^/api(?:/.*)?$',
        '^/(.*)$',
      ]);
      expect(outputPlan(env).functions[1]?.config).toEqual({ maxDuration: 300 });
    }
  });
});
