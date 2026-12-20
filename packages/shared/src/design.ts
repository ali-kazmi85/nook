/**
 * Design tokens for code that cannot read CSS variables (the Konva canvas).
 * Mirrors `apps/web/src/styles/tokens.css`; a unit test keeps the two in sync.
 * Source: docs/design-system.md.
 */

export const coreColors = {
  paper: '#F6F1E9',
  surface: '#FFFDF9',
  line: '#E6DDD0',
  mutedInk: '#6B6158',
  ink: '#2A2420',
  clay: '#B0502C',
  /** Text and icons on clay, ink or participant-colored fills (name tags, handles). */
  onAccent: '#FFFFFF',
} as const;

export type CoreColor = keyof typeof coreColors;

export const noteColors = {
  butter: '#F8E4A5',
  peach: '#F5CBB3',
  sage: '#CDDFC7',
  sky: '#CEDCE9',
} as const;

export type NoteColor = keyof typeof noteColors;

export const DEFAULT_NOTE_COLOR: NoteColor = 'butter';

/** Per-session participant colors. Index 0 is always the local participant ("You"). */
export const participantColors = ['#B44E29', '#4D7958', '#3C6B9A', '#885985', '#8A6320'] as const;

/** Pill background, status dot, and label text (darker so it meets WCAG AA 4.5:1). */
export const statusColors = {
  live: { background: '#E2ECE1', dot: '#5E7B5F', text: '#3F5A44' },
  reconnecting: { background: '#F6E6CD', dot: '#C58C25', text: '#734811' },
  offline: { background: '#F6DBD4', dot: '#AD4225', text: '#862F1A' },
} as const;

/**
 * The states the status pill shows (RT-10). `syncing` (#242), for a first download still
 * arriving on an open socket, wears the Reconnecting colors: not Live yet, but under way.
 */
export type ConnectionStatus = keyof typeof statusColors | 'syncing';

export const shadows = {
  note: '0 4px 12px rgba(42, 36, 32, 0.1)',
  card: '0 8px 24px rgba(42, 36, 32, 0.06)',
  toast: '0 8px 24px rgba(42, 36, 32, 0.14)',
} as const;

export const radii = {
  control: 10,
  card: 16,
  cardLarge: 20,
  toolbar: 16,
  note: 2,
  shape: 12,
  pill: 999,
} as const;

export const spacing = [4, 8, 12, 16, 24, 32, 48, 64] as const;

/** Color for the participant at `index` in session join order. Cycles after the palette runs out. */
export function participantColor(index: number): string {
  const size = participantColors.length;
  const i = ((Math.trunc(index) % size) + size) % size;
  return participantColors[i] ?? participantColors[0];
}
