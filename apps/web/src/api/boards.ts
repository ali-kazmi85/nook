import {
  ApiErrorCode,
  apiErrorSchema,
  createBoardResponseSchema,
  type CreateBoardResponse,
} from '@nook/shared';

export type ResolveBoardResult =
  | { ok: true; board: CreateBoardResponse }
  | { ok: false; kind: 'invalid-name'; message: string }
  | { ok: false; kind: 'rate-limited'; retryAfterSeconds: number | null }
  | { ok: false; kind: 'unavailable' }
  | { ok: false; kind: 'server-error' };

function retryAfterSeconds(res: Response): number | null {
  const value = Number(res.headers.get('Retry-After'));
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : null;
}

async function invalidNameMessage(res: Response): Promise<string | null> {
  const parsed = apiErrorSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success || parsed.data.error.code !== ApiErrorCode.invalidBoardName) return null;
  return parsed.data.error.message;
}

/**
 * Resolves a board name to its board via `POST /api/boards`, creating it if it's new
 * (PRD 3.2). Network failures and 503s are `unavailable`; any other failed or malformed
 * response is a `server-error`.
 */
export async function resolveBoard(
  name: string,
  signal?: AbortSignal,
): Promise<ResolveBoardResult> {
  let res: Response;
  try {
    res = await fetch('/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, kind: 'unavailable' };
  }

  if (res.ok) {
    const parsed = createBoardResponseSchema.safeParse(await res.json().catch(() => null));
    return parsed.success ? { ok: true, board: parsed.data } : { ok: false, kind: 'server-error' };
  }
  if (res.status === 429)
    return { ok: false, kind: 'rate-limited', retryAfterSeconds: retryAfterSeconds(res) };
  if (res.status === 503) return { ok: false, kind: 'unavailable' };
  if (res.status === 400) {
    const message = await invalidNameMessage(res);
    if (message) return { ok: false, kind: 'invalid-name', message };
  }
  return { ok: false, kind: 'server-error' };
}
