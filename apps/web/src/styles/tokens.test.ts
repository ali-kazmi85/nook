import { coreColors, noteColors, participantColors, shadows, statusColors } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { findHexLiterals } from './hexLiterals';
import tokensCss from './tokens.css?raw';

const sources = import.meta.glob<string>(['../**/*.{ts,tsx,css}', '!../**/tokens.css'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

function cssVars(css: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const [, name, value] of css.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    if (name && value) vars.set(name, value.trim().toUpperCase());
  }
  return vars;
}

const H = '#';

describe('findHexLiterals', () => {
  it('finds 3, 4, 6 and 8 digit hex colors', () => {
    const src = `a { color: ${H}fff; b: ${H}ABCD; c: ${H}a1b2c3; d: ${H}a1b2c3d4; }`;
    expect(findHexLiterals(src)).toEqual([`${H}fff`, `${H}ABCD`, `${H}a1b2c3`, `${H}a1b2c3d4`]);
  });

  it('finds colors in TS strings and inside CSS functions', () => {
    expect(findHexLiterals(`const c = '${H}B0502C';`)).toEqual([`${H}B0502C`]);
    expect(findHexLiterals(`linear-gradient(${H}fff, ${H}000)`)).toEqual([`${H}fff`, `${H}000`]);
  });

  it('ignores issue references, entities and longer identifiers', () => {
    expect(findHexLiterals(`// TODO(${H}123): later`)).toEqual([]);
    expect(findHexLiterals(`&${H}123; ${H}feedback ${H}section`)).toEqual([]);
  });
});

describe('design tokens', () => {
  it('scans the web sources', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(5);
  });

  it('has no hex color literals in apps/web/src outside tokens.css', () => {
    const offenders = Object.entries(sources)
      .map(([file, source]) => ({ file, hex: findHexLiterals(source) }))
      .filter(({ hex }) => hex.length > 0);
    expect(offenders).toEqual([]);
  });

  it('keeps tokens.css in sync with @nook/shared', () => {
    const vars = cssVars(tokensCss);
    const expected: Record<string, string> = {
      '--paper': coreColors.paper,
      '--surface': coreColors.surface,
      '--line': coreColors.line,
      '--muted-ink': coreColors.mutedInk,
      '--ink': coreColors.ink,
      '--clay': coreColors.clay,
      '--note-butter': noteColors.butter,
      '--note-peach': noteColors.peach,
      '--note-sage': noteColors.sage,
      '--note-sky': noteColors.sky,
      '--status-live-bg': statusColors.live.background,
      '--status-live-fg': statusColors.live.foreground,
      '--status-reconnecting-bg': statusColors.reconnecting.background,
      '--status-reconnecting-fg': statusColors.reconnecting.foreground,
      '--status-offline-bg': statusColors.offline.background,
      '--status-offline-fg': statusColors.offline.foreground,
      '--shadow-note': shadows.note,
      '--shadow-card': shadows.card,
      '--shadow-toast': shadows.toast,
    };
    participantColors.forEach((color, i) => {
      expected[`--participant-${i + 1}`] = color;
    });
    for (const [name, value] of Object.entries(expected)) {
      expect(vars.get(name), name).toBe(value.toUpperCase());
    }
  });
});
