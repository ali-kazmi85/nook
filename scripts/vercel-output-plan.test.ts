import { describe, expect, it } from 'vitest';
import { outputPlan } from './vercel-output-plan.mjs';

describe('Vercel build output plan', () => {
  it('ships the REST function and the gateway, routed before the REST catch-all', () => {
    const plan = outputPlan();

    expect(plan.functions.map((f) => f.name)).toEqual(['api', 'api/sync']);
    expect(plan.routes.map((r) => r.src ?? r.handle)).toEqual([
      'filesystem',
      '^/api/sync/[^/]+/?$',
      '^/api(?:/.*)?$',
      '^/(.*)$',
    ]);
    expect(plan.functions[1]?.config).toEqual({ regions: ['iad1'], maxDuration: 300 });
  });

  it('pins every function to the Neon region (iad1, aws-us-east-1)', () => {
    for (const fn of outputPlan().functions) {
      expect(fn.config.regions, fn.name).toEqual(['iad1']);
    }
  });

  it('routes sync URLs with a query string to the gateway (Vercel matches the path only)', () => {
    const sync = outputPlan().routes.find((r) => r.dest === '/api/sync');
    expect(
      new RegExp(sync?.src ?? '$^').test(new URL('http://x/api/sync/board?v=1').pathname),
    ).toBe(true);
  });
});
