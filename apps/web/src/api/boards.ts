import {
  ApiErrorCode,
  apiErrorSchema,
  boardSchema,
  createBoardResponseSchema,
  type BoardInfo,
  type CreateBoardResponse,
} from '@nook/shared';

/** Failures every boards request can have. */
export type BoardsRequestFailure =
  | { ok: false; kind: 'rate-limited'; retryAfterSeconds: number | null }
  | { ok: false; kind: 'unavailable' }
  | { ok: false; kind: 'server-error' };

export type ResolveBoardResult =
  | { ok: true; board: CreateBoardResponse }
  | { ok: false; kind: 'invalid-name'; message: string }
  | BoardsRequestFailure;

export type LookupBoardResult =
  | { ok: true; board: BoardInfo }
  | { ok: false; kind: 'not-found' }
  | BoardsRequestFailure;

function retryAfterSeconds(res: Response): number | null {
  const value = Number(res.headers.get('Retry-After'));
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : null;
}

async function invalidNameMessage(res: Response): Promise<string | null> {
  const parsed = apiErrorSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success || parsed.data.error.code !== ApiErrorCode.invalidBoardName) return null;
  return parsed.data.error.message;
}

/** Sends a request; a network failure is `unavailable`, unless the caller aborted it. */
async function send(
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<Response | null> {
  try {
    return await fetch(url, { ...init, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/** The failure for a response that isn't one of the request's own outcomes. */
function failure(res: Response | null): BoardsRequestFailure {
  if (!res || res.status === 503) return { ok: false, kind: 'unavailable' };
  if (res.status === 429)
    return { ok: false, kind: 'rate-limited', retryAfterSeconds: retryAfterSeconds(res) };
  return { ok: false, kind: 'server-error' };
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
  const res = await send(
    '/api/boards',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    },
    signal,
  );
  if (res?.ok) {
    const parsed = createBoardResponseSchema.safeParse(await res.json().catch(() => null));
    return parsed.success ? { ok: true, board: parsed.data } : { ok: false, kind: 'server-error' };
  }
  if (res?.status === 400) {
    const message = await invalidNameMessage(res);
    if (message) return { ok: false, kind: 'invalid-name', message };
  }
  return failure(res);
}

/**
 * Looks a board up by slug via `GET /api/boards/:slug`, without creating it. A 404
 * is `not-found`; other failures map as in `resolveBoard`.
 */
export async function lookupBoard(slug: string, signal?: AbortSignal): Promise<LookupBoardResult> {
  const res = await send(`/api/boards/${encodeURIComponent(slug)}`, {}, signal);
  if (res?.ok) {
    const parsed = boardSchema.safeParse(await res.json().catch(() => null));
    return parsed.success ? { ok: true, board: parsed.data } : { ok: false, kind: 'server-error' };
  }
  if (res?.status === 404) return { ok: false, kind: 'not-found' };
  return failure(res);
}
