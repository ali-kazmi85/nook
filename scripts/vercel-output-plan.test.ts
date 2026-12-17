import { describe, expect, it } from 'vitest';
import { SPA_PATHS, SPA_SECURITY_HEADERS } from './security-headers.mjs';
import { outputPlan, syncGatewayDecision } from './vercel-output-plan.mjs';

const names = (env: NodeJS.ProcessEnv) => outputPlan(env).functions.map((f) => f.name);
/** The routes after the security headers, which come first in every plan. */
const routes = (env: NodeJS.ProcessEnv) =>
  outputPlan(env)
    .routes.slice(1)
    .map((r) => r.src ?? r.handle);

describe('Vercel build output plan', () => {
  it.each([
    { VERCEL: '1' },
    { VERCEL: '1', VERCEL_ENV: '' },
    { VERCEL: '1', VERCEL_ENV: 'staging' },
    { VERCEL_ENV: 'staging' },
  ])('fails closed and leaves the gateway out for %o', (env) => {
    expect(names(env)).toEqual(['api']);
    expect(routes(env)).toEqual(['filesystem', '^/api(?:/.*)?$', '^/(.*)$']);
  });

  it.each([
    { VERCEL: '1', VERCEL_ENV: 'production' },
    { VERCEL: '1', VERCEL_ENV: 'preview' },
    { VERCEL: '1', VERCEL_ENV: 'development' },
    { VERCEL_ENV: 'production' },
    { VERCEL_ENV: 'preview' },
    {},
  ])('ships the gateway, routed before the REST catch-all, for %o', (env) => {
    expect(names(env)).toEqual(['api', 'api/sync']);
    expect(routes(env)).toEqual(['filesystem', '^/api/sync/[^/]+/?$', '^/api(?:/.*)?$', '^/(.*)$']);
    expect(outputPlan(env).functions[1]?.config).toEqual({ regions: ['iad1'], maxDuration: 300 });
  });

  it.each([{ VERCEL: '1', VERCEL_ENV: 'production' }, { VERCEL: '1', VERCEL_ENV: 'preview' }, {}])(
    'pins every function to the Neon region (iad1, aws-us-east-1) for %o',
    (env) => {
      for (const fn of outputPlan(env).functions) {
        expect(fn.config.regions, fn.name).toEqual(['iad1']);
      }
    },
  );

  it.each([{ VERCEL: '1', VERCEL_ENV: 'production' }, { VERCEL: '1', VERCEL_ENV: 'preview' }, {}])(
    'sends the security headers on every page and asset, but not the API, for %o (#24)',
    (env) => {
      const [first] = outputPlan(env).routes;
      expect(first).toEqual({ src: SPA_PATHS, headers: SPA_SECURITY_HEADERS, continue: true });
      const spa = new RegExp(first?.src ?? '$^');
      for (const path of ['/', '/b/design-sync', '/assets/index-abc.js', '/apiary', '/b/api']) {
        expect(spa.test(path), path).toBe(true);
      }
      for (const path of ['/api', '/api/', '/api/health', '/api/sync/design-sync']) {
        expect(spa.test(path), path).toBe(false);
      }
    },
  );

  it('logs the decision with its input', () => {
    expect(syncGatewayDecision({ VERCEL: '1', VERCEL_ENV: 'preview' })).toBe(
      'sync gateway: included (VERCEL_ENV=preview, VERCEL set)',
    );
    expect(syncGatewayDecision({ VERCEL: '1', VERCEL_ENV: 'production' })).toBe(
      'sync gateway: included (VERCEL_ENV=production, VERCEL set)',
    );
    expect(syncGatewayDecision({ VERCEL: '1' })).toBe(
      'sync gateway: excluded (VERCEL_ENV unset, VERCEL set)',
    );
    expect(syncGatewayDecision({})).toBe('sync gateway: included (VERCEL_ENV unset)');
  });

  it('routes sync URLs with a query string to the gateway (Vercel matches the path only)', () => {
    const sync = outputPlan({}).routes.find((r) => r.dest === '/api/sync');
    const path = new URL('http://x/api/sync/board?v=1').pathname;
    expect(new RegExp(sync?.src ?? '$^').test(path)).toBe(true);
  });

  it.each([{ VERCEL: '1', VERCEL_ENV: 'production' }, { VERCEL: '1', VERCEL_ENV: 'preview' }, {}])(
    'schedules the idle-board compaction daily, as Hobby allows, routed to the api function for %o',
    (env) => {
      const plan = outputPlan(env);
      expect(plan.crons).toEqual([{ path: '/api/cron/compact', schedule: '0 4 * * *' }]);
      expect(plan.functions[0]?.config).toEqual({ regions: ['iad1'], maxDuration: 120 });
      for (const { path, schedule } of plan.crons) {
        // A fixed minute and hour with every other field `*`: at most once a day.
        expect(schedule).toMatch(/^\d{1,2} \d{1,2} \* \* \*$/);
        const route = plan.routes.find((r) => r.src && new RegExp(r.src).test(path));
        expect(route?.dest).toBe('/api');
      }
    },
  );
});
