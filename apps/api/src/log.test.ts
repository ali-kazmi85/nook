import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { errorSummary } from './log';

describe('errorSummary', () => {
  it('never includes a failed query, its params or the database message', () => {
    const cause = Object.assign(new Error('invalid input syntax: "secret-board"'), {
      code: '22P02',
      routine: 'string_to_uuid',
    });
    const error = new DrizzleQueryError(
      'select * from boards where slug = $1',
      ['secret-board'],
      cause,
    );

    const summary = errorSummary(error);

    expect(summary).toEqual({ error_code: '22P02', error: 'query failed in string_to_uuid' });
    expect(JSON.stringify(summary)).not.toContain('secret-board');
    expect(JSON.stringify(summary)).not.toContain('select');
  });

  it('summarizes a query error without a cause', () => {
    expect(errorSummary(new DrizzleQueryError('q', [new Uint8Array(1e6)]))).toEqual({
      error_code: 'query_failed',
      error: 'query failed',
    });
  });

  it('keeps the code and a bounded message for other errors', () => {
    const error = Object.assign(new Error('x'.repeat(1000)), { code: 'ECONNRESET' });

    const summary = errorSummary(error);

    expect(summary.error_code).toBe('ECONNRESET');
    expect(summary.error).toHaveLength(200);
    expect(errorSummary('boom')).toEqual({ error_code: 'unknown', error: 'boom' });
  });
});
