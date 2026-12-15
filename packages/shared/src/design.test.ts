import { describe, expect, it } from 'vitest';
import { participantColor, participantColors, statusColors } from './design';

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r = 0, g = 0, b = 0] = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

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

describe('statusColors', () => {
  it.each(Object.entries(statusColors))('%s label text meets WCAG AA on its pill', (_, c) => {
    expect(contrast(c.text, c.background)).toBeGreaterThanOrEqual(4.5);
  });
});
