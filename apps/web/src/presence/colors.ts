import { participantColor, participantColors, type ParticipantColor } from '@nook/shared';

/** How every participant sees themselves: clay, palette index 0 (docs/design-system.md). */
export const SELF_COLOR = participantColor(0);

/**
 * The colors others see a participant in. Clay is left out: it is what everyone sees
 * themselves in, so nobody else should look like "you".
 */
export const SHARED_COLORS: readonly ParticipantColor[] = participantColors.slice(1);

/**
 * The color to publish, given the colors others on the board already use: the first
 * free one, or once all are taken, the least used (earliest in the palette on a tie).
 */
export function pickParticipantColor(taken: readonly string[]): ParticipantColor {
  const uses = (color: string) => taken.filter((used) => used === color).length;
  return SHARED_COLORS.reduce((best, color) => (uses(color) < uses(best) ? color : best));
}
