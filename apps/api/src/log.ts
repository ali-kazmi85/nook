import { DrizzleQueryError } from 'drizzle-orm';

const MAX_MESSAGE = 200;

export interface ErrorSummary {
  error_code: string;
  error: string;
}

function field(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = (value as Record<string, unknown>)[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/**
 * A log-safe summary of an error. Database errors never contribute their message,
 * query or params: drizzle's message embeds the SQL and its params (board slugs,
 * update and snapshot bytes), and Postgres messages can quote input values. They
 * are logged by SQLSTATE code and the server routine that raised them.
 */
export function errorSummary(error: unknown): ErrorSummary {
  if (error instanceof DrizzleQueryError) {
    const cause = error.cause;
    const code = field(cause, 'code') ?? field(cause, 'name') ?? 'query_failed';
    const routine = field(cause, 'routine');
    return { error_code: code, error: routine ? `query failed in ${routine}` : 'query failed' };
  }
  if (error instanceof Error) {
    return {
      error_code: field(error, 'code') ?? error.name,
      error: error.message.slice(0, MAX_MESSAGE),
    };
  }
  return { error_code: 'unknown', error: String(error).slice(0, MAX_MESSAGE) };
}
