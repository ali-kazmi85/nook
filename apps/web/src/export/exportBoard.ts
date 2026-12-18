import { getObjectsSorted, type BoardObject } from '@nook/shared';
import type * as Y from 'yjs';
import { contentBounds } from '@/canvas/bounds';
import { downloadBlob } from './download';
import { embeddedFontFaces, EMBEDDED_FAMILY } from './fontFaces';
import { exportFileName, exportFrame } from './frame';
import { renderPng } from './png';
import { boardSvg } from './svg';
import { layoutText } from './textLayout';

/**
 * Exporting the whole board (PRD 4.6). Loaded on demand, the first time someone
 * exports, so the board itself doesn't load it.
 */

export type ExportFormat = 'png' | 'svg';

export interface ExportOptions {
  /** PNG only: no paper background. */
  transparent: boolean;
}

function allText(objects: readonly BoardObject[]): string {
  return objects.map((object) => ('text' in object ? object.text : '')).join('');
}

/**
 * Konva measures and wraps text with whatever font is loaded when it lays it out, so
 * the subsets of Inter the text needs, at both weights it is drawn in, load first.
 * If they can't, the text is laid out in the fallback font the canvas would use too.
 */
async function loadFonts(text: string): Promise<void> {
  if (text === '') return;
  await Promise.all(
    [400, 500].map((weight) =>
      document.fonts.load(`${weight} 16px '${EMBEDDED_FAMILY}'`, text).catch(() => []),
    ),
  );
}

/**
 * Downloads the board as `<slug>-YYYY-MM-DD.png|svg`, read from the doc as it is now:
 * every object, wherever the board is panned. False, with nothing downloaded, when the
 * board is empty.
 */
export async function exportBoard(
  doc: Y.Doc,
  slug: string,
  format: ExportFormat,
  options: ExportOptions,
): Promise<boolean> {
  const objects = getObjectsSorted(doc);
  const bounds = contentBounds(objects);
  if (!bounds) return false;
  const frame = exportFrame(bounds);
  const text = allText(objects);
  await loadFonts(text);
  const blob =
    format === 'png'
      ? await renderPng(objects, frame, options)
      : new Blob(
          [boardSvg(objects, { frame, layoutText, fontFaces: await embeddedFontFaces(text) })],
          { type: 'image/svg+xml' },
        );
  downloadBlob(blob, exportFileName(slug, format, new Date()));
  return true;
}
