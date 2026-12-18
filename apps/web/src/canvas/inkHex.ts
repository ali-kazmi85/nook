import { coreColors, participantColors, type InkColor } from '@nook/shared';

/** Ink colors from the design tokens (sage and blue are the participant greens and blues). */
export const inkHex: Record<InkColor, string> = {
  ink: coreColors.ink,
  clay: coreColors.clay,
  sage: participantColors[1],
  blue: participantColors[2],
};
