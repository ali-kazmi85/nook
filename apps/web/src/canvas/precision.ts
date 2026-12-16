/**
 * Rounds a coordinate or pressure to a hundredth, the precision strokes are stored and
 * broadcast at: finer than any zoom level shows, and far fewer JSON bytes than a full
 * float. Adding 0 turns a rounded -0 into 0.
 */
export const roundHundredths = (value: number) => Math.round(value * 100) / 100 + 0;
