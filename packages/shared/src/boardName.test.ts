import { describe, expect, it } from 'vitest';
import {
  BOARD_NAME_MAX_LENGTH,
  DISPLAY_NAME_MAX_LENGTH,
  normalizeBoardName,
  validateDisplayName,
} from './boardName';

describe('normalizeBoardName', () => {
  it.each([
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
  ])('%j → %j', (input, slug) => {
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

  it('is idempotent on its own output', () => {
    for (const name of ['  Design Sync ', 'Café Ideas', 'ＲＯＡＤＭＡＰ\u3000２０２６']) {
      const first = normalizeBoardName(name);
      expect(first.ok).toBe(true);
      if (first.ok) expect(normalizeBoardName(first.slug)).toEqual(first);
    }
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['\t\n ', 'empty'],
    ['\u3000\u3000', 'empty'],
    ['!!!', 'no-letters-or-numbers'],
    ['- _ / . ?', 'no-letters-or-numbers'],
    ['🎨🖌\uFE0F', 'no-letters-or-numbers'],
    ['a'.repeat(BOARD_NAME_MAX_LENGTH + 1), 'too-long'],
    [`x${' '.repeat(BOARD_NAME_MAX_LENGTH)}y`, 'too-long'],
  ])('rejects %j as %s', (input, reason) => {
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
