import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import {
  BOARD_NAME_INPUT_MAX_LENGTH,
  BOARD_NAME_MAX_LENGTH,
  boardDisplayName,
  createBoardRequestSchema,
  normalizeBoardName,
  type BoardInfo,
  type BoardNameError,
  type CreateBoardResponse,
} from '@nook/shared';
import { apiError, rateLimited } from '../http/errors';
import { rateLimitKey } from '../http/rate-limit-key';
import { BOARD_CREATIONS_PER_IP, REST_REQUESTS_PER_IP, type RateLimiter } from '../rate-limit';
import { refuseOrigin, type OriginPolicy } from '../sync/origin';
import type { BoardDirectory, BoardRecord } from './directory';

/** Largest `POST /api/boards` body, in bytes. */
export const MAX_BOARD_BODY_BYTES = 4 * 1024;

export interface BoardsDeps {
  directory: BoardDirectory;
  /** ADR-007 REST limit, per client IP, on every boards request. */
  requestLimiter: RateLimiter;
  /** ADR-007 creation limit, per client IP, spent only when a board is actually created. */
  creationLimiter: RateLimiter;
  /** The client address; limits count it under `rateLimitKey` (an IPv6 /64, #56). */
  clientIp: (c: Context) => string;
}

/** Which pages may call the boards API: the gateway's rule (ADR-013, #227). */
export interface OriginCheck {
  policy: OriginPolicy;
  /** Read `X-Forwarded-Host` and `-Proto` (behind Vercel's proxy, like `x-forwarded-for`). */
  trustProxy: boolean;
}

/** The methods the boards routes answer; `OPTIONS` lists them and grants no CORS. */
const ALLOWED_METHODS = 'GET, HEAD, POST, OPTIONS';

const NAME_ERRORS: Record<BoardNameError, string> = {
  empty: 'Board name is empty.',
  'too-long': `Board names are at most ${BOARD_NAME_MAX_LENGTH} characters.`,
  'no-letters-or-numbers': 'Board names need at least one letter or number.',
};

const slugParam = z.string().min(1).max(BOARD_NAME_INPUT_MAX_LENGTH);

const JSON_CONTENT_TYPE = /^application\/json\s*(;|$)/i;

/** The public view of a board: never its database id (CLAUDE.md rule 6). */
function toBoardInfo({ slug, displayName }: BoardRecord): BoardInfo {
  return { slug, displayName };
}

function log(event: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, ...fields }));
}

/**
 * `POST /boards` resolves a name to its board, creating it if absent (WB-01,
 * WB-02); `GET /boards/:slug` returns its metadata or 404. A request another site's
 * page started answers 403 before anything else (`origins`, ADR-013). `deps` returns
 * null when there's no database, and every other route then answers 503.
 */
export function boardsRoutes(deps: () => BoardsDeps | null, origins: OriginCheck) {
  const app = new Hono<{ Variables: { deps: BoardsDeps; clientKey: string } }>();

  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    // First, so another site's page spends none of its visitor's limits (#227).
    const refusal = refuseOrigin(c.req.header(), origins.policy, origins.trustProxy);
    if (refusal) {
      log('rest_origin_refused', refusal);
      return apiError(c, 403, 'forbidden', 'Requests from other sites are not allowed.');
    }
    const d = deps();
    if (!d) return apiError(c, 503, 'unavailable', 'Boards are unavailable.');
    const clientKey = rateLimitKey(d.clientIp(c));
    if (!(await d.requestLimiter.hit(clientKey))) {
      log('rest_rate_limited');
      return rateLimited(c, REST_REQUESTS_PER_IP);
    }
    c.set('deps', d);
    c.set('clientKey', clientKey);
    await next();
  });

  // No `Access-Control-Allow-*` header anywhere: the web app calls the API from its own
  // origin (ADR-003), so a browser never lets another origin read or send past a preflight.
  app.options('*', (c) => {
    c.header('Allow', ALLOWED_METHODS);
    return c.body(null, 204);
  });

  app.post(
    '/',
    bodyLimit({
      maxSize: MAX_BOARD_BODY_BYTES,
      onError: (c) => apiError(c, 413, 'payload_too_large', 'Request body is too large.'),
    }),
    async (c) => {
      if (!JSON_CONTENT_TYPE.test(c.req.header('content-type') ?? '')) {
        return apiError(c, 415, 'unsupported_media_type', 'Send the body as application/json.');
      }
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return apiError(c, 400, 'invalid_request', 'Request body is not valid JSON.');
      }
      const request = createBoardRequestSchema.safeParse(body);
      if (!request.success) {
        return apiError(c, 400, 'invalid_request', 'Expected a body like { "name": "…" }.');
      }
      const name = normalizeBoardName(request.data.name);
      if (!name.ok) return apiError(c, 400, 'invalid_board_name', NAME_ERRORS[name.reason]);

      const { directory, creationLimiter } = c.get('deps');
      const existing = await directory.find(name.slug);
      if (existing) {
        return c.json({ ...toBoardInfo(existing), created: false } satisfies CreateBoardResponse);
      }
      if (!(await creationLimiter.hit(c.get('clientKey')))) {
        log('board_create_rate_limited');
        return rateLimited(c, BOARD_CREATIONS_PER_IP);
      }
      const { board, created } = await directory.createIfAbsent(
        name.slug,
        boardDisplayName(request.data.name),
      );
      if (created) log('board_create', { board_id: board.id });
      return c.json(
        { ...toBoardInfo(board), created } satisfies CreateBoardResponse,
        created ? 201 : 200,
      );
    },
  );

  app.get('/:slug', async (c) => {
    const param = slugParam.safeParse(c.req.param('slug'));
    if (!param.success) return apiError(c, 400, 'invalid_board_name', NAME_ERRORS['too-long']);
    const name = normalizeBoardName(param.data);
    if (!name.ok) return apiError(c, 400, 'invalid_board_name', NAME_ERRORS[name.reason]);
    const board = await c.get('deps').directory.find(name.slug);
    if (!board) return apiError(c, 404, 'not_found', 'Board not found.');
    return c.json(toBoardInfo(board) satisfies BoardInfo);
  });

  return app;
}
