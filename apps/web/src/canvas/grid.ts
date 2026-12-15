import type { Camera, Size } from './camera';

/** Dot spacing at 100%, in world units (design system: ~24px). */
export const GRID_SPACING = 24;
/** Below this on-screen spacing every other dot is dropped, so density stays bounded. */
export const MIN_SCREEN_SPACING = 16;
/** At or above this on-screen spacing dots are added halfway, so the paper never looks bare. */
export const MAX_SCREEN_SPACING = MIN_SCREEN_SPACING * 4;
const DOT_RADIUS = 1.5;

export interface GridLayout {
  /** On-screen distance between dots, in CSS pixels. */
  step: number;
  /** Screen position of the first dot at or before the top-left corner. */
  originX: number;
  originY: number;
  columns: number;
  rows: number;
  radius: number;
}

function positiveModulo(value: number, modulus: number): number {
  return ((value % modulus) + modulus) % modulus;
}

/**
 * Where to draw the dot grid for the visible region only. Dots sit on world
 * multiples of the spacing, so they move and scale with the camera. Zoomed far out
 * the spacing doubles until dots are at least `MIN_SCREEN_SPACING` apart on screen;
 * zoomed far in it halves until they are closer than `MAX_SCREEN_SPACING`.
 */
export function gridLayout(camera: Camera, viewport: Size): GridLayout {
  let step = GRID_SPACING * camera.zoom;
  while (step < MIN_SCREEN_SPACING) step *= 2;
  while (step >= MAX_SCREEN_SPACING) step /= 2;
  const originX = positiveModulo(camera.x, step) - step;
  const originY = positiveModulo(camera.y, step) - step;
  return {
    step,
    originX,
    originY,
    columns: Math.ceil((viewport.width - originX) / step) + 1,
    rows: Math.ceil((viewport.height - originY) / step) + 1,
    radius: Math.min(2.5, Math.max(1, DOT_RADIUS * camera.zoom)),
  };
}
