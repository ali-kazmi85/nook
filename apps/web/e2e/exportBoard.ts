import { readFile } from 'node:fs/promises';
import { expect, type Page } from '@playwright/test';

/** Helpers for the export tests (#25), shared by Chromium and WebKit. */

export const exportButton = (page: Page) =>
  page.getByRole('banner').getByRole('button', { name: 'Export' });
export const exportMenu = (page: Page) => page.getByRole('menu', { name: 'Export' });
export const exportItem = (page: Page, format: 'PNG' | 'SVG') =>
  exportMenu(page).getByRole('menuitem', { name: `${format} (whole board)` });
export const transparentToggle = (page: Page) =>
  exportMenu(page).getByRole('menuitemcheckbox', { name: 'Transparent PNG background' });

/** Records every CSP violation on the page, from before it loads. */
export async function watchCsp(page: Page) {
  await page.addInitScript(() => {
    const violations: string[] = [];
    Object.assign(window, { __violations: violations });
    document.addEventListener('securitypolicyviolation', (event) =>
      violations.push(`${event.violatedDirective} ${event.blockedURI}`),
    );
  });
}

export const cspViolations = (page: Page) =>
  page.evaluate(() => (window as unknown as { __violations: string[] }).__violations);

export interface Downloaded {
  name: string;
  data: Buffer;
}

/** Chooses a format in the Export menu and returns the file it downloads. */
export async function exportAs(page: Page, format: 'PNG' | 'SVG'): Promise<Downloaded> {
  if (!(await exportMenu(page).isVisible())) await exportButton(page).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    exportItem(page, format).click(),
  ]);
  const path = await download.path();
  return { name: download.suggestedFilename(), data: await readFile(path) };
}

/** The file name an export made today in the page's time zone should have. */
export async function todaysName(page: Page, slug: string, extension: 'png' | 'svg') {
  const day = await page.evaluate(() => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  });
  return `${slug}-${day}.${extension}`;
}

/** A PNG's pixel size, read from its IHDR header. */
export function pngDimensions(png: Buffer): { width: number; height: number } {
  expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
  expect(png.subarray(12, 16).toString('latin1')).toBe('IHDR');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** `#RRGGBB` plus alpha, or `transparent` for a fully transparent pixel. */
export type Pixel = string;

/**
 * Decodes the PNG in the page and reads it back: the color of each point, and the
 * distinct colors inside each region (`[x, y, width, height]`), in PNG pixels.
 */
export async function readPng(
  page: Page,
  png: Buffer,
  points: [number, number][],
  regions: [number, number, number, number][] = [],
): Promise<{ points: Pixel[]; regions: Pixel[][] }> {
  return page.evaluate(
    async ({ data, points, regions }) => {
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), {
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
      });
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('no 2d context');
      context.drawImage(bitmap, 0, 0);
      const hex = (data: Uint8ClampedArray, i: number) => {
        if (data[i + 3] === 0) return 'transparent';
        const rgb = [0, 1, 2].map((k) => (data[i + k] ?? 0).toString(16).padStart(2, '0'));
        return `#${rgb.join('').toUpperCase()}${data[i + 3] === 255 ? '' : `/${data[i + 3]}`}`;
      };
      return {
        points: points.map(([x, y]) => hex(context.getImageData(x, y, 1, 1).data, 0)),
        regions: regions.map(([x, y, w, h]) => {
          const data = context.getImageData(x, y, w, h).data;
          const colors = new Set<string>();
          for (let i = 0; i < data.length; i += 4) colors.add(hex(data, i));
          return [...colors];
        }),
      };
    },
    { data: png.toString('base64'), points, regions },
  );
}

export interface ParsedSvg {
  error: string | null;
  root: string;
  viewBox: string | null;
  /** Objects drawn, by type. */
  types: Record<string, number>;
  /** Elements inside the objects, by tag name. */
  tags: Record<string, number>;
  /** Each `<text>`'s lines, joined with newlines. */
  texts: string[];
  scripts: number;
  fontFace: boolean;
}

/** Parses the SVG as XML in the page, the way a browser would read the file. */
export function parseSvg(page: Page, svg: string): Promise<ParsedSvg> {
  return page.evaluate((source) => {
    const doc = new DOMParser().parseFromString(source, 'image/svg+xml');
    const error = doc.querySelector('parsererror');
    const count = (elements: Iterable<Element>, key: (el: Element) => string) => {
      const counts: Record<string, number> = {};
      for (const el of elements) counts[key(el)] = (counts[key(el)] ?? 0) + 1;
      return counts;
    };
    const objects = [...doc.querySelectorAll('[data-type]')];
    return {
      error: error ? (error.textContent ?? 'parse error') : null,
      root: doc.documentElement.localName,
      viewBox: doc.documentElement.getAttribute('viewBox'),
      types: count(objects, (el) => el.getAttribute('data-type') ?? ''),
      tags: count(
        objects.flatMap((el) => [...el.querySelectorAll('*')]),
        (el) => el.localName,
      ),
      texts: [...doc.querySelectorAll('text')].map((text) =>
        [...text.querySelectorAll('tspan')].map((line) => line.textContent).join('\n'),
      ),
      scripts: doc.getElementsByTagName('script').length,
      fontFace: /@font-face\{font-family:'Inter Variable'/.test(
        doc.querySelector('style')?.textContent ?? '',
      ),
    };
  }, svg);
}
