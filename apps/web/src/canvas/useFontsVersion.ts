import { useEffect, useState } from 'react';

/** The family a CSS font shorthand names, without quotes: `400 16px 'Inter Variable'` → Inter Variable. */
export function fontFamilyOf(font: string): string {
  const match = /\d+(?:\.\d+)?px\s+(.+)$/.exec(font);
  return (
    (match?.[1] ?? font)
      .split(',')[0]
      ?.trim()
      .replace(/^['"]|['"]$/g, '') ?? ''
  );
}

/** Whether any of the loaded faces is of `family` (browsers may report it quoted). */
export function loadsFamily(faces: Iterable<{ family: string }>, family: string): boolean {
  for (const face of faces) {
    if (face.family.replace(/^['"]|['"]$/g, '') === family) return true;
  }
  return false;
}

/**
 * Counts loads of the note font's faces, starting at 0. Konva measures and wraps text
 * with whatever font is loaded when a node is drawn, so text drawn before Inter arrives
 * keeps the fallback's line breaks; keying text nodes on this redraws them. Loads of
 * other fonts (Fraunces in the top bar) don't count.
 */
export function useFontsVersion(font: string): number {
  const [version, setVersion] = useState(0);
  const [loadedAtFirstRender] = useState(() => document.fonts.check(font));
  useEffect(() => {
    const fonts = document.fonts;
    const family = fontFamilyOf(font);
    let active = true;
    const bump = () => {
      if (active) setVersion((current) => current + 1);
    };
    function onLoadingDone(event: FontFaceSetLoadEvent) {
      if (loadsFamily(event.fontfaces, family)) bump();
    }
    fonts.addEventListener('loadingdone', onLoadingDone);
    // Makes sure the font is requested even if nothing in the DOM uses it yet; the
    // `loadingdone` above reports when it arrives.
    if (!fonts.check(font)) fonts.load(font).catch(() => undefined);
    // It arrived between the first render and now, before anyone was listening.
    else if (!loadedAtFirstRender) queueMicrotask(bump);
    return () => {
      active = false;
      fonts.removeEventListener('loadingdone', onLoadingDone);
    };
  }, [font, loadedAtFirstRender]);
  return version;
}
