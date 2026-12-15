import { describe, expect, it } from 'vitest';
import {
  BOARD_NAME_MAX_LENGTH,
  boardDisplayName,
  DISPLAY_NAME_MAX_LENGTH,
  normalizeBoardName,
  validateDisplayName,
} from './boardName';

const ARABIC_HARAKAT = 'م\u064Eر\u0652ح\u064Eب\u064Bا';

const BASIC_SLUGS = [
  ['  Design Sync ', 'design-sync'],
  ['DESIGN-sync', 'design-sync'],
  ['design   sync', 'design-sync'],
  ['Design_Sync!', 'design-sync'],
  ['--design--sync--', 'design-sync'],
  ['design\tsync\n', 'design-sync'],
  ['Q3 / Planning: Roadmap', 'q3-planning-roadmap'],
  ['Café Ideas', 'café-ideas'],
  ['Cafe\u0301 Ideas', 'café-ideas'],
  ['ＲＯＡＤＭＡＰ\u3000２０２６', 'roadmap-2026'],
  ['sprint １２', 'sprint-12'],
  ['Ｄｅｓｉｇｎ\u3000Ｓｙｎｃ', 'design-sync'],
  ['東京 チーム', '東京-チーム'],
  ['Straße Plan', 'straße-plan'],
  ['42', '42'],
  ['a', 'a'],
] as const;

const ATTACHED_MARK_SLUGS = [
  ['हिन्दी', 'हिन्दी'],
  ['हिन्दी टीम', 'हिन्दी-टीम'],
  ['ह न द', 'ह-न-द'],
  ['ทีมออกแบบ', 'ทีมออกแบบ'],
  ['ทีม ออกแบบ', 'ทีม-ออกแบบ'],
  [ARABIC_HARAKAT, ARABIC_HARAKAT],
  [`${ARABIC_HARAKAT} 2026`, `${ARABIC_HARAKAT}-2026`],
  ['a\u0301\u0323b', 'ạ\u0301b'],
] as const;

const DOTTED_I_SLUGS = [
  ['İstanbul', 'istanbul'],
  ['İSTANBUL', 'istanbul'],
  ['i\u0307stanbul', 'istanbul'],
  ['istanbul', 'istanbul'],
  ['Ị\u0307', 'ị'],
  ['I\u0323\u0307', 'ị'],
] as const;

/** Case folding can produce sequences that only compose after a second NFKC. */
const RENORMALIZED_SLUGS = [
  ['İ\u0301', 'í'],
  ['İ\u0308', 'ï'],
  ['İ\u0303', 'ĩ'],
  ['Ά\u0345', 'ᾴ'],
] as const;

const ORPHAN_MARK_SLUGS = [
  ['\u0301abc', 'abc'],
  ['a \u0301b', 'a-b'],
  ['a-\u0301', 'a'],
  ['a!\u0308\u0301!b', 'a-b'],
  ['a🖌\uFE0Fb', 'a-b'],
] as const;

const DEFAULT_IGNORABLE_SLUGS = [
  ['design\uFE0Fsync', 'designsync'],
  ['abc\uFE0F', 'abc'],
  ['abc\u{E0100}', 'abc'],
  ['a\u180Bb', 'ab'],
  ['a\u034Fb', 'ab'],
  ['a\u034F\u0301', 'á'],
  ['soft\u00ADhyphen', 'softhyphen'],
  ['design\u200Bsync', 'designsync'],
  ['\u202Eevil\u202C', 'evil'],
  ['\uFEFFboard', 'board'],
  ['1\uFE0F\u20E3', '1\u20E3'],
] as const;

/** ZWNJ and ZWJ are stripped like other default ignorables (#48). */
const JOINER_SLUGS = [
  ['a\u200Cb', 'ab'],
  ['a\u200Db', 'ab'],
  ['\u200Cabc\u200D', 'abc'],
  ['می\u200Cخواهم', 'میخواهم'],
  ['می\u200Cخواهم برم', 'میخواهم-برم'],
  ['کتاب\u200Cها', 'کتابها'],
  ['क्\u200Dष', 'क्ष'],
  ['क्\u200Cष', 'क्ष'],
  ['র\u200D্যাব', 'র্যাব'],
  ['ന്\u200D', 'ന്'],
  ['a \u200C\u0301b', 'a-b'],
  ['👩\u200D💻 team', 'team'],
  ['a👩\u200D💻b', 'a-b'],
] as const;

const REJECTED = [
  ['', 'empty'],
  ['   ', 'empty'],
  ['\t\n ', 'empty'],
  ['\u3000\u3000', 'empty'],
  ['\u200B\uFE0F', 'empty'],
  ['\u200C\u200D', 'empty'],
  ['!!!', 'no-letters-or-numbers'],
  ['- _ / . ?', 'no-letters-or-numbers'],
  ['🎨🖌\uFE0F', 'no-letters-or-numbers'],
  ['👩\u200D💻', 'no-letters-or-numbers'],
  ['\u200D\u0301', 'no-letters-or-numbers'],
  ['\u0301\u0301', 'no-letters-or-numbers'],
  ['- \u0301 \u0308 -', 'no-letters-or-numbers'],
  ['\u0E35\u0E48', 'no-letters-or-numbers'],
  ['a'.repeat(BOARD_NAME_MAX_LENGTH + 1), 'too-long'],
  [`x${' '.repeat(BOARD_NAME_MAX_LENGTH)}y`, 'too-long'],
] as const;

describe('normalizeBoardName', () => {
  it.each(BASIC_SLUGS)('%j → %j', (input, slug) => {
    expect(normalizeBoardName(input)).toEqual({ ok: true, slug });
  });

  it('maps different spellings of the same name to the same slug (AC-08)', () => {
    const slugs = [
      'Design Sync',
      '  design sync  ',
      'DESIGN-SYNC',
      'design---sync',
      'Design_Sync',
    ].map((name) => normalizeBoardName(name));
    expect(new Set(slugs.map((r) => (r.ok ? r.slug : r.reason)))).toEqual(new Set(['design-sync']));
  });

  it.each(REJECTED)('rejects %j as %s', (input, reason) => {
    expect(normalizeBoardName(input)).toEqual({ ok: false, reason });
  });

  it('accepts exactly 60 characters, ignoring surrounding whitespace', () => {
    const name = 'a'.repeat(BOARD_NAME_MAX_LENGTH);
    expect(normalizeBoardName(`  ${name}  `)).toEqual({ ok: true, slug: name });
  });

  it('counts astral characters once toward the limit', () => {
    const name = '𠀀'.repeat(BOARD_NAME_MAX_LENGTH);
    expect(normalizeBoardName(name)).toEqual({ ok: true, slug: name });
  });

  describe('combining marks (#37)', () => {
    it.each(ATTACHED_MARK_SLUGS)('keeps marks attached to letters: %j → %j', (input, slug) => {
      expect(normalizeBoardName(input)).toEqual({ ok: true, slug });
    });

    it('no longer collides "हिन्दी" with "ह न द"', () => {
      expect(normalizeBoardName('हिन्दी')).not.toEqual(normalizeBoardName('ह न द'));
    });

    it.each(DOTTED_I_SLUGS)('drops the dot above on i: %j → %j', (input, slug) => {
      expect(normalizeBoardName(input)).toEqual({ ok: true, slug });
    });

    it.each(RENORMALIZED_SLUGS)('renormalizes after case folding: %j → %j', (input, slug) => {
      expect(normalizeBoardName(input)).toEqual({ ok: true, slug });
    });

    it.each(ORPHAN_MARK_SLUGS)('drops marks not attached to a letter: %j → %j', (input, slug) => {
      expect(normalizeBoardName(input)).toEqual({ ok: true, slug });
    });

    it.each(DEFAULT_IGNORABLE_SLUGS)('strips invisible characters: %j → %j', (input, slug) => {
      expect(normalizeBoardName(input)).toEqual({ ok: true, slug });
    });

    it.each(JOINER_SLUGS)('strips ZWNJ and ZWJ (#48): %j → %j', (input, slug) => {
      expect(normalizeBoardName(input)).toEqual({ ok: true, slug });
    });

    it('puts names that differ only by a joiner on the same board (#48)', () => {
      expect(normalizeBoardName('می\u200Cخواهم')).toEqual(normalizeBoardName('میخواهم'));
      expect(normalizeBoardName('क्\u200Dष')).toEqual(normalizeBoardName('क्\u200Cष'));
    });

    it('counts combining marks toward the 60-code-point limit', () => {
      const name = 'हि'.repeat(BOARD_NAME_MAX_LENGTH / 2);
      expect(normalizeBoardName(name)).toEqual({ ok: true, slug: name });
      expect(normalizeBoardName(`${name}ि`)).toEqual({ ok: false, reason: 'too-long' });
    });
  });

  it.each(
    [
      ...BASIC_SLUGS,
      ...ATTACHED_MARK_SLUGS,
      ...DOTTED_I_SLUGS,
      ...RENORMALIZED_SLUGS,
      ...ORPHAN_MARK_SLUGS,
      ...DEFAULT_IGNORABLE_SLUGS,
      ...JOINER_SLUGS,
      ...REJECTED,
    ].map(([input]) => input),
  )('is idempotent on its own output: %j', (input) => {
    const first = normalizeBoardName(input);
    if (first.ok) expect(normalizeBoardName(first.slug)).toEqual(first);
  });
});

describe('validateDisplayName', () => {
  it.each([
    ['Ali', 'Ali'],
    ['  Ada Lovelace  ', 'Ada Lovelace'],
    ['Zoë', 'Zoë'],
    ['Bo\u0000b', 'Bob'],
    ['Eve\u0007\u001b[31m', 'Eve[31m'],
    ['\u0085Mallory\u009f', 'Mallory'],
    ['line\nbreak', 'linebreak'],
    ['Tab\there', 'Tabhere'],
    ['\u202Eevil\u202C', 'evil'],
    ['\u2066iso\u2069', 'iso'],
    ['Zero\u200BWidth', 'ZeroWidth'],
    ['Non\u200CJoiner', 'NonJoiner'],
    ['Left\u200EMark', 'LeftMark'],
    ['Right\u200FMark', 'RightMark'],
    ['Arabic\u061CMark', 'ArabicMark'],
    ['Line\u2028Sep', 'LineSep'],
    ['Para\u2029Sep', 'ParaSep'],
    ['\uFEFFBOM', 'BOM'],
    ['Sam 👩\u200D💻', 'Sam 👩\u200D💻'],
    ['x', 'x'],
  ])('%j → %j', (input, name) => {
    expect(validateDisplayName(input)).toEqual({ ok: true, name });
  });

  it('keeps casing and inner spacing', () => {
    expect(validateDisplayName('McKenzie  O’Neil')).toEqual({ ok: true, name: 'McKenzie  O’Neil' });
  });

  it('accepts exactly 32 characters after trimming', () => {
    const name = 'n'.repeat(DISPLAY_NAME_MAX_LENGTH);
    expect(validateDisplayName(` ${name} `)).toEqual({ ok: true, name });
  });

  it('applies the length limit after stripping control characters', () => {
    const name = 'n'.repeat(DISPLAY_NAME_MAX_LENGTH);
    expect(validateDisplayName(`${name}\u0000\u0000`)).toEqual({ ok: true, name });
  });

  it.each([
    ['', 'empty'],
    ['    ', 'empty'],
    ['\u0000\u0001\u0002', 'empty'],
    ['\u200B', 'empty'],
    ['\u200B\u200C\u200E\u200F\u061C\uFEFF', 'empty'],
    [' \u2028\u2029 ', 'empty'],
    [' \n\t ', 'empty'],
    ['n'.repeat(DISPLAY_NAME_MAX_LENGTH + 1), 'too-long'],
  ])('rejects %j as %s', (input, reason) => {
    expect(validateDisplayName(input)).toEqual({ ok: false, reason });
  });
});

describe('boardDisplayName', () => {
  it("keeps the creator's casing, collapsing and trimming whitespace", () => {
    expect(boardDisplayName('  Design   Sync \n')).toBe('Design Sync');
  });

  it('strips controls, bidi overrides and invisible characters', () => {
    expect(boardDisplayName('De\u0000sign\u202E Sy\u200Bnc\uFE0F\u00AD')).toBe('Design Sync');
  });

  it('keeps ZWJ so emoji sequences render', () => {
    expect(boardDisplayName('👩\u200D💻 Team')).toBe('👩\u200D💻 Team');
  });

  it('composes to NFC', () => {
    expect(boardDisplayName('Cafe\u0301')).toBe('Caf\u00E9');
  });
});
