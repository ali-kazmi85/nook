/** Board limits from ADR-007. Enforced by the doc helpers and by `applyValidatedUpdate`. */
export const MAX_OBJECTS = 5_000;
export const MAX_STROKE_POINTS = 2_000;
export const MAX_TEXT_LENGTH = 10_000;
export const MAX_MESSAGE_BYTES = 1_048_576;
export const MAX_SNAPSHOT_BYTES = 20 * 1_048_576;
