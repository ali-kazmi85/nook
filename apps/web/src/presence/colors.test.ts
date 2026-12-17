import { participantColors } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { pickParticipantColor, SELF_COLOR, SHARED_COLORS } from './colors';

const [, sage, blue, plum, ochre] = participantColors;

describe('participant colors', () => {
  it('shows everyone themselves in clay, and never gives clay to anyone else', () => {
    expect(SELF_COLOR).toBe(participantColors[0]);
    expect(SHARED_COLORS).not.toContain(SELF_COLOR);
    expect(SHARED_COLORS).toEqual([sage, blue, plum, ochre]);
  });

  it('picks the first color nobody uses', () => {
    expect(pickParticipantColor([])).toBe(sage);
    expect(pickParticipantColor([sage])).toBe(blue);
    expect(pickParticipantColor([blue, sage, ochre])).toBe(plum);
    // Clay in use (an old client) doesn't stop anyone from getting a free color.
    expect(pickParticipantColor([participantColors[0]])).toBe(sage);
  });

  it('once all are taken, picks the least used, earliest in the palette on a tie', () => {
    expect(pickParticipantColor([sage, blue, plum, ochre])).toBe(sage);
    expect(pickParticipantColor([sage, blue, plum, ochre, sage])).toBe(blue);
    expect(pickParticipantColor([sage, sage, blue, blue, plum, ochre, ochre])).toBe(plum);
  });
});
