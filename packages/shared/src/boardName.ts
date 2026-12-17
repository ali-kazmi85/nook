/**
 * Board names are 1–60 code points after canonicalizing (NFKC, lowercase,
 * default-ignorables stripped, dot above on `i` dropped, NFKC again) and
 * trimming (ADR-006).
 */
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
/**
 * Invisible default-ignorable characters (variation selectors, CGJ, soft hyphen,
 * zero-width space, ZWNJ, ZWJ, bidi controls, …) never change a slug (#48).
 */
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
/** An `i` and its marks in NFD, so U+0307 is found even after reordered lower-class marks. */
const I_WITH_MARKS = /i\p{M}+/gu;
const DOT_ABOVE = /\u0307/g;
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
 * Lowercased, canonical form of a name: NFKC, lowercase, strip default
 * ignorables, drop U+0307 on `i` (`İ` lowercases to `i` + U+0307), then NFKC
 * again so case folding can't leave a non-normalized sequence (`"İ\u0301"` → `í`).
 */
function canonicalize(input: string): string {
  return input
    .normalize('NFKC')
    .toLowerCase()
    .replace(DEFAULT_IGNORABLE, '')
    .normalize('NFD')
    .replace(I_WITH_MARKS, (run) => run.replace(DOT_ABOVE, ''))
    .normalize('NFKC')
    .trim();
}

/**
 * Turns a board name into its slug (ADR-006): canonicalize, trim, drop orphaned
 * combining marks, collapse every run of non-letters/non-marks/non-numbers to
 * `-`, strip edge dashes. Idempotent on its own output.
 * `"  Design Sync "` → `design-sync`, `"हिन्दी टीम"` → `हिन्दी-टीम`.
 */
export function normalizeBoardName(input: string): NormalizeBoardNameResult {
  const trimmed = canonicalize(input);
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  if (codePointLength(trimmed) > BOARD_NAME_MAX_LENGTH) return { ok: false, reason: 'too-long' };

  const slug = trimmed
    .replace(ORPHAN_MARKS, '')
    .replace(SEPARATOR_RUN, '-')
    .replace(EDGE_DASHES, '');
  if (slug.length === 0) return { ok: false, reason: 'no-letters-or-numbers' };
  return { ok: true, slug };
}

/** Default ignorables other than ZWJ, which emoji sequences need to render. */
const IGNORABLE_EXCEPT_ZWJ = /(?!\u200D)\p{Default_Ignorable_Code_Point}/gu;
const WHITESPACE_RUN = /\s+/gu;

/**
 * The title stored for a new board: the first creator's casing (ADR-006), in NFC,
 * without controls or invisible characters, whitespace collapsed and trimmed. Call
 * it only on names that {@link normalizeBoardName} accepts.
 */
export function boardDisplayName(input: string): string {
  return input
    .normalize('NFC')
    .replace(WHITESPACE_RUN, ' ')
    .replace(UNSAFE_DISPLAY_CHARS, '')
    .replace(IGNORABLE_EXCEPT_ZWJ, '')
    .replace(WHITESPACE_RUN, ' ')
    .trim();
}

/**
 * Invisible characters a display name drops (#24): every default ignorable (Hangul
 * fillers, word joiner, invisible operators, tag characters, soft hyphen, CGJ, Mongolian
 * vowel separator, …) but ZWJ and the text/emoji variation selectors, which emoji need.
 */
const IGNORABLE_EXCEPT_EMOJI = /(?!\u200D|\uFE0E|\uFE0F)\p{Default_Ignorable_Code_Point}/gu;

/** Strips control and invisible characters, trims, and enforces 1–32 characters (ADR-007). */
export function validateDisplayName(input: string): ValidateDisplayNameResult {
  const name = input.replace(UNSAFE_DISPLAY_CHARS, '').replace(IGNORABLE_EXCEPT_EMOJI, '').trim();
  if (name.length === 0) return { ok: false, reason: 'empty' };
  if (codePointLength(name) > DISPLAY_NAME_MAX_LENGTH) return { ok: false, reason: 'too-long' };
  return { ok: true, name };
}
