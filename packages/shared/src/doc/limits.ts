/** Board limits from ADR-007. Enforced by the doc helpers and by `applyValidatedUpdate`. */
export const MAX_OBJECTS = 5_000;
export const MAX_STROKE_POINTS = 2_000;
export const MAX_TEXT_LENGTH = 10_000;
export const MAX_MESSAGE_BYTES = 1_048_576;
export const MAX_SNAPSHOT_BYTES = 20 * 1_048_576;
/**
 * The gateway's inbound byte budget per connection (ADR-007, amended by #19): a token
 * bucket of `burst` bytes, refilled by `perSecond`. Clients pace large uploads within
 * it (ADR-011).
 */
export const MESSAGE_BYTE_BUDGET = {
  burst: 8 * MAX_MESSAGE_BYTES,
  perSecond: 2 * MAX_MESSAGE_BYTES,
} as const;
