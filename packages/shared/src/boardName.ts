/** Board names are 1–60 characters after NFKC normalization and trimming (ADR-006). */
export const BOARD_NAME_MAX_LENGTH = 60;

/** Display names are 1–32 characters after sanitizing and trimming (ADR-007). */
export const DISPLAY_NAME_MAX_LENGTH = 32;

export type BoardNameError = 'empty' | 'too-long' | 'no-letters-or-numbers';

export type NormalizeBoardNameResult =
  { ok: true; slug: string } | { ok: false; reason: BoardNameError };

export type DisplayNameError = 'empty' | 'too-long';

export type ValidateDisplayNameResult =
  { ok: true; name: string } | { ok: false; reason: DisplayNameError };

/** Runs of anything that isn't a letter, combining mark or number become `-`. */
const SEPARATOR_RUN = /[^\p{L}\p{M}\p{N}]+/gu;
/** Combining marks not attached to a letter or number (at the start or after a separator). */
const ORPHAN_MARKS = /(?<![\p{L}\p{M}\p{N}])\p{M}+/gu;
/** `İ` lowercases to `i` + U+0307 COMBINING DOT ABOVE; drop the dot so it matches `i`. */
const DOTTED_I = /i\u0307/g;
const EDGE_DASHES = /^-+|-+$/g;

/**
 * C0/C1 controls, invisible zero-width and bidi marks (ZWJ is kept for emoji),
 * line/paragraph separators, BOM, and bidi embeddings, overrides and isolates.
 */
const UNSAFE_DISPLAY_CHARS =
  /[\p{Cc}\u061C\u200B\u200C\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/gu;

/** Length in Unicode code points, so astral characters count once. */
function codePointLength(value: string): number {
  return [...value].length;
}

/**
 * Turns a board name into its slug (ADR-006): NFKC, lowercase, trim, fold
 * `i` + U+0307 to `i`, drop orphaned combining marks, collapse every run of
 * non-letters/non-marks/non-numbers to `-`, strip edge dashes.
 * `"  Design Sync "` → `design-sync`, `"हिन्दी टीम"` → `हिन्दी-टीम`.
 */
export function normalizeBoardName(input: string): NormalizeBoardNameResult {
  const trimmed = input.normalize('NFKC').toLowerCase().trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  if (codePointLength(trimmed) > BOARD_NAME_MAX_LENGTH) return { ok: false, reason: 'too-long' };

  const slug = trimmed
    .replace(DOTTED_I, 'i')
    .replace(ORPHAN_MARKS, '')
    .replace(SEPARATOR_RUN, '-')
    .replace(EDGE_DASHES, '');
  if (slug.length === 0) return { ok: false, reason: 'no-letters-or-numbers' };
  return { ok: true, slug };
}

/** Strips control characters, trims, and enforces 1–32 characters (ADR-007). */
export function validateDisplayName(input: string): ValidateDisplayNameResult {
  const name = input.replace(UNSAFE_DISPLAY_CHARS, '').trim();
  if (name.length === 0) return { ok: false, reason: 'empty' };
  if (codePointLength(name) > DISPLAY_NAME_MAX_LENGTH) return { ok: false, reason: 'too-long' };
  return { ok: true, name };
}
