import type { Bounds } from '@/canvas/camera';

/** Space around the content in an export, in world units (PRD 4.6). */
export const EXPORT_PADDING = 32;
/** PNG pixels per world unit, unless that would pass {@link MAX_PNG_SIDE}. */
export const PNG_SCALE = 2;
/** The longest a PNG side may be, in pixels ("8k"). */
export const MAX_PNG_SIDE = 8192;
/**
 * The most pixels a PNG may have: just under iOS Safari's canvas limit (16,777,216,
 * 4096²), past which it can't encode the canvas at all.
 */
export const MAX_PNG_PIXELS = 16_000_000;

export interface ExportFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The content bounds plus the padding on every side, rounded outwards to whole units. */
export function exportFrame(bounds: Bounds): ExportFrame {
  const x = Math.floor(bounds.minX - EXPORT_PADDING);
  const y = Math.floor(bounds.minY - EXPORT_PADDING);
  return {
    x,
    y,
    width: Math.ceil(bounds.maxX + EXPORT_PADDING) - x,
    height: Math.ceil(bounds.maxY + EXPORT_PADDING) - y,
  };
}

export interface PngSize {
  /** Pixels per world unit. */
  scale: number;
  width: number;
  height: number;
}

/**
 * The PNG's size: the frame at {@link PNG_SCALE}, or, when that would pass
 * {@link MAX_PNG_SIDE} on a side or {@link MAX_PNG_PIXELS} in all, scaled down evenly
 * until it fits both. Scaled-down sides round down, so rounding never breaks a cap.
 */
export function pngSize(frame: ExportFrame): PngSize {
  const scale = Math.min(
    PNG_SCALE,
    MAX_PNG_SIDE / Math.max(frame.width, frame.height),
    Math.sqrt(MAX_PNG_PIXELS / (frame.width * frame.height)),
  );
  // The frame is whole units, so 2× is exact. The epsilon keeps a side that lands
  // exactly on a cap (8192) from flooring to 8191.
  const side = (length: number) => Math.max(1, Math.floor(length * scale + 1e-9));
  return { scale, width: side(frame.width), height: side(frame.height) };
}

const pad = (value: number) => String(value).padStart(2, '0');

/** `<slug>-YYYY-MM-DD.<extension>`, with the local date. */
export function exportFileName(slug: string, extension: 'png' | 'svg', date: Date): string {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${slug}-${day}.${extension}`;
}
