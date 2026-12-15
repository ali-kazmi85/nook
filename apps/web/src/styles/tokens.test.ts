import {
  coreColors,
  noteColors,
  participantColors,
  radii,
  shadows,
  spacing,
  statusColors,
} from '@nook/shared';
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

  it('flags colors wrapped in parentheses', () => {
    expect(findHexLiterals(`drop-shadow(${H}000)`)).toEqual([`${H}000`]);
    expect(findHexLiterals(`(${H}222222)`)).toEqual([`${H}222222`]);
  });

  it('ignores HTML entities and longer identifiers', () => {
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
      '--on-accent': coreColors.onAccent,
      '--radius-control': `${radii.control}px`,
      '--radius-card': `${radii.card}px`,
      '--radius-card-lg': `${radii.cardLarge}px`,
      '--radius-toolbar': `${radii.toolbar}px`,
      '--radius-note': `${radii.note}px`,
      '--radius-shape': `${radii.shape}px`,
      '--radius-pill': `${radii.pill}px`,
      '--shadow-note': shadows.note,
      '--shadow-card': shadows.card,
      '--shadow-toast': shadows.toast,
    };
    participantColors.forEach((color, i) => {
      expected[`--participant-${i + 1}`] = color;
    });
    spacing.forEach((size, i) => {
      expected[`--space-${i + 1}`] = `${size}px`;
    });
    for (const [state, { background, dot, text }] of Object.entries(statusColors)) {
      expected[`--status-${state}-bg`] = background;
      expected[`--status-${state}-dot`] = dot;
      expected[`--status-${state}-text`] = text;
    }
    for (const [name, value] of Object.entries(expected)) {
      expect(vars.get(name), name).toBe(value.toUpperCase());
    }
    const unmirrored = [...vars.keys()].filter(
      (name) => !(name in expected) && !/^--(font|focus)-/.test(name),
    );
    expect(unmirrored, 'tokens.css vars missing from @nook/shared').toEqual([]);
  });
});
