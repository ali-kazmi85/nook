import type { InkColor } from '@nook/shared';

/** Ink colors as design-token CSS variables (sage and blue are the participant green and blue). */
export const INK_CSS: Record<InkColor, string> = {
  ink: 'var(--ink)',
  clay: 'var(--clay)',
  sage: 'var(--participant-2)',
  blue: 'var(--participant-3)',
};
