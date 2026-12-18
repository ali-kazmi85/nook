/**
 * Embeds the board's text font in an SVG export, so the file shows Inter wherever it
 * is opened, with no font installed and nothing fetched. Only the subsets (unicode
 * ranges) the text needs are embedded, taken from the `@font-face` rules the page
 * itself loaded.
 */

export const EMBEDDED_FAMILY = 'Inter Variable';

/** `U+0000-00FF, U+0131, U+4??` as inclusive code point ranges. */
export function parseUnicodeRange(value: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const part of value.split(',')) {
    const match = /^\s*U\+([0-9A-F?]+)(?:-([0-9A-F]+))?\s*$/i.exec(part);
    if (!match?.[1]) continue;
    const start = match[1];
    const end = match[2] ?? start;
    ranges.push([parseInt(start.replace(/\?/g, '0'), 16), parseInt(end.replace(/\?/g, 'F'), 16)]);
  }
  return ranges;
}

/** Whether any character of `text` falls in one of `ranges`. */
export function coversAny(ranges: readonly [number, number][], text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (ranges.some(([start, end]) => code >= start && code <= end)) return true;
  }
  return false;
}

interface FaceSource {
  /** The font file's URL, absolute or `data:`. */
  url: string;
  unicodeRange: string;
}

/**
 * A `url()` from a stylesheet, as CSS resolves it: against the stylesheet's own URL,
 * or the document's for an inline sheet (no `href`).
 */
export function resolveFontUrl(url: string, sheetHref: string | null, baseURI: string): string {
  return new URL(url, sheetHref ?? baseURI).href;
}

function unquote(value: string): string {
  return value.trim().replace(/^(["'])(.*)\1$/, '$2');
}

/** The page's `@font-face` rules for the embedded family: their file URL and range. */
function pageFaces(): FaceSource[] {
  const faces: FaceSource[] = [];
  for (const sheet of document.styleSheets) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue; // A stylesheet from another origin: never ours.
    }
    for (const rule of rules) {
      if (!(rule instanceof CSSFontFaceRule)) continue;
      if (unquote(rule.style.getPropertyValue('font-family')) !== EMBEDDED_FAMILY) continue;
      const url = /url\((["']?)(.+?)\1\)/.exec(rule.style.getPropertyValue('src'))?.[2];
      if (!url) continue;
      faces.push({
        url: resolveFontUrl(url, sheet.href, document.baseURI),
        unicodeRange: rule.style.getPropertyValue('unicode-range'),
      });
    }
  }
  return faces;
}

function base64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return btoa(chunks.join(''));
}

/** The font file as a `data:` URL. One already inlined by the build is used as it is. */
async function dataUrl(url: string): Promise<string> {
  if (url.startsWith('data:')) return url;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return `data:font/woff2;base64,${base64(new Uint8Array(await response.arrayBuffer()))}`;
}

async function embed(face: FaceSource): Promise<string> {
  const src = await dataUrl(face.url);
  const range = face.unicodeRange ? `unicode-range:${face.unicodeRange};` : '';
  return `@font-face{font-family:'${EMBEDDED_FAMILY}';font-style:normal;font-weight:100 900;src:url(${src}) format('woff2');${range}}`;
}

/**
 * `@font-face` rules embedding each subset of the font that `text` uses. A subset that
 * can't be fetched is left out: the SVG then names the font and its fallbacks, so the
 * text is still all there, in a system font where Inter isn't installed.
 */
export async function embeddedFontFaces(text: string): Promise<string> {
  const used = pageFaces().filter(
    (face) => !face.unicodeRange || coversAny(parseUnicodeRange(face.unicodeRange), text),
  );
  const rules = await Promise.allSettled(used.map(embed));
  return rules
    .filter((rule): rule is PromiseFulfilledResult<string> => rule.status === 'fulfilled')
    .map((rule) => rule.value)
    .join('');
}
