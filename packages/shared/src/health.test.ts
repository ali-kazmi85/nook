import { describe, expect, it } from 'vitest';
import { healthResponseSchema } from './health';

describe('healthResponseSchema', () => {
  it('accepts a healthy response', () => {
    expect(
      healthResponseSchema.parse({ ok: true, version: 'abc1234', environment: 'preview' }),
    ).toEqual({ ok: true, version: 'abc1234', environment: 'preview' });
  });

  it('rejects a response that is not ok', () => {
    expect(
      healthResponseSchema.safeParse({ ok: false, version: 'abc1234', environment: 'local' })
        .success,
    ).toBe(false);
  });

  it('rejects a missing version', () => {
    expect(healthResponseSchema.safeParse({ ok: true, environment: 'local' }).success).toBe(false);
    expect(
      healthResponseSchema.safeParse({ ok: true, version: '', environment: 'local' }).success,
    ).toBe(false);
  });

  it('rejects a missing environment', () => {
    expect(healthResponseSchema.safeParse({ ok: true, version: 'abc1234' }).success).toBe(false);
    expect(
      healthResponseSchema.safeParse({ ok: true, version: 'abc1234', environment: '' }).success,
    ).toBe(false);
  });
});
