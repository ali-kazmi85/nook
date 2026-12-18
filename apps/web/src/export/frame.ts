import type { Bounds } from '@/canvas/camera';

/** Space around the content in an export, in world units (PRD 4.6). */
export const EXPORT_PADDING = 32;
/** PNG pixels per world unit, unless that would pass {@link MAX_PNG_SIDE}. */
export const PNG_SCALE = 2;
/** The longest a PNG side may be, in pixels ("8k"). */
export const MAX_PNG_SIDE = 8192;

/** The exported area in world units: whole units, so it maps to whole pixels. */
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
 * The PNG's size: the frame at {@link PNG_SCALE}, or, when either side would pass
 * {@link MAX_PNG_SIDE}, scaled down evenly so the longer side is exactly that.
 */
export function pngSize(frame: ExportFrame): PngSize {
  const scale = Math.min(PNG_SCALE, MAX_PNG_SIDE / Math.max(frame.width, frame.height));
  const side = (length: number) => Math.min(MAX_PNG_SIDE, Math.max(1, Math.round(length * scale)));
  return { scale, width: side(frame.width), height: side(frame.height) };
}

const pad = (value: number) => String(value).padStart(2, '0');

/** `<slug>-YYYY-MM-DD.<extension>`, with the local date. */
export function exportFileName(slug: string, extension: 'png' | 'svg', date: Date): string {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${slug}-${day}.${extension}`;
}
