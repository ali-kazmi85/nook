import { describe, expect, it } from 'vitest';
import { healthResponseSchema } from './health';

describe('healthResponseSchema', () => {
  it('accepts a healthy response', () => {
    expect(healthResponseSchema.parse({ ok: true, version: 'abc1234' })).toEqual({
      ok: true,
      version: 'abc1234',
    });
  });

  it('rejects a response that is not ok', () => {
    expect(healthResponseSchema.safeParse({ ok: false, version: 'abc1234' }).success).toBe(false);
  });

  it('rejects a missing version', () => {
    expect(healthResponseSchema.safeParse({ ok: true }).success).toBe(false);
    expect(healthResponseSchema.safeParse({ ok: true, version: '' }).success).toBe(false);
  });
});
