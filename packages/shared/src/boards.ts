import { z } from 'zod';
import { BOARD_NAME_MAX_LENGTH } from './boardName';

/**
 * Longest raw board name the API reads, in UTF-16 units. Generous next to the
 * 60-code-point limit after canonicalizing (ADR-006), so invisible characters and
 * extra spaces are still accepted, while normalization work stays bounded.
 */
export const BOARD_NAME_INPUT_MAX_LENGTH = BOARD_NAME_MAX_LENGTH * 4;

/** Body of `POST /api/boards`. Unknown keys are rejected. */
export const createBoardRequestSchema = z.strictObject({
  name: z.string().max(BOARD_NAME_INPUT_MAX_LENGTH),
});

export type CreateBoardRequest = z.infer<typeof createBoardRequestSchema>;

/** A board as the API exposes it: the slug is its only identifier (ADR-006). */
export const boardSchema = z.strictObject({
  slug: z.string().min(1),
  displayName: z.string().min(1),
});

export type BoardInfo = z.infer<typeof boardSchema>;

/** Response of `POST /api/boards`: the board, and whether this request created it. */
export const createBoardResponseSchema = boardSchema.extend({ created: z.boolean() });

export type CreateBoardResponse = z.infer<typeof createBoardResponseSchema>;

/** Error codes every `/api/*` error response uses. */
export const ApiErrorCode = {
  invalidRequest: 'invalid_request',
  invalidBoardName: 'invalid_board_name',
  notFound: 'not_found',
  payloadTooLarge: 'payload_too_large',
  unsupportedMediaType: 'unsupported_media_type',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  rateLimited: 'rate_limited',
  unavailable: 'unavailable',
  internal: 'internal',
} as const;

export type ApiErrorCodeValue = (typeof ApiErrorCode)[keyof typeof ApiErrorCode];

/** The error body shape of every `/api/*` error response. */
export const apiErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.enum(ApiErrorCode),
    message: z.string(),
  }),
});

export type ApiError = z.infer<typeof apiErrorSchema>;
