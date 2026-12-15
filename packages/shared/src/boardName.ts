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

const NON_ALPHANUMERIC_RUN = /[^\p{L}\p{N}]+/gu;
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
 * Turns a board name into its slug (ADR-006): NFKC, lowercase, trim, collapse
 * every run of non-letters/non-numbers to `-`, strip edge dashes.
 * `"  Design Sync "` → `design-sync`.
 */
export function normalizeBoardName(input: string): NormalizeBoardNameResult {
  const trimmed = input.normalize('NFKC').toLowerCase().trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  if (codePointLength(trimmed) > BOARD_NAME_MAX_LENGTH) return { ok: false, reason: 'too-long' };

  const slug = trimmed.replace(NON_ALPHANUMERIC_RUN, '-').replace(EDGE_DASHES, '');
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
