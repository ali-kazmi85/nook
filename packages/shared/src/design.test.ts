import { describe, expect, it } from 'vitest';
import { participantColor, participantColors } from './design';

describe('participantColor', () => {
  it('returns the palette in order', () => {
    participantColors.forEach((color, i) => expect(participantColor(i)).toBe(color));
  });

  it('cycles after the palette runs out', () => {
    expect(participantColor(participantColors.length)).toBe(participantColors[0]);
    expect(participantColor(participantColors.length + 2)).toBe(participantColors[2]);
  });

  it('handles negative and fractional indexes', () => {
    expect(participantColor(-1)).toBe(participantColors[participantColors.length - 1]);
    expect(participantColor(1.7)).toBe(participantColors[1]);
  });
});
