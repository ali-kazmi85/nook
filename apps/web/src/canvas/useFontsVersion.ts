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
 * Remembers which faces of one family have loaded, so a load reported twice (by a
 * `loadingdone` event and by the `document.fonts.load()` promise) counts once.
 */
export class FamilyLoads<Face extends { family: string }> {
  private readonly seen = new Set<Face>();

  constructor(private readonly family: string) {}

  /** Records the faces; true if any of them is a newly loaded face of the family. */
  add(faces: Iterable<Face>): boolean {
    let added = false;
    for (const face of faces) {
      if (this.seen.has(face) || !loadsFamily([face], this.family)) continue;
      this.seen.add(face);
      added = true;
    }
    return added;
  }
}

/**
 * Counts loads of the note font's faces, starting at 0. Konva measures and wraps text
 * with whatever font is loaded when a node is drawn, so text drawn before Inter arrives
 * keeps the fallback's line breaks; keying text nodes on this redraws them. Loads of
 * other fonts (Fraunces in the top bar) don't count.
 *
 * Loads are seen two ways because neither is enough alone: WebKit fires no
 * `loadingdone` events, and only `loadingdone` reports faces pulled in later by the
 * DOM (another unicode-range subset). Each face counts once.
 */
export function useFontsVersion(font: string): number {
  const [version, setVersion] = useState(0);
  const [loadedAtFirstRender] = useState(() => document.fonts.check(font));
  useEffect(() => {
    const fonts = document.fonts;
    const loads = new FamilyLoads<FontFace>(fontFamilyOf(font));
    let active = true;
    const record = (faces: Iterable<FontFace>) => {
      if (active && loads.add(faces)) setVersion((current) => current + 1);
    };
    function onLoadingDone(event: FontFaceSetLoadEvent) {
      record(event.fontfaces);
    }
    fonts.addEventListener('loadingdone', onLoadingDone);
    if (!fonts.check(font)) {
      fonts.load(font).then(record, () => undefined);
    } else if (!loadedAtFirstRender) {
      // It arrived between the first render and now, before anyone was listening.
      queueMicrotask(() => {
        if (active) setVersion((current) => current + 1);
      });
    }
    return () => {
      active = false;
      fonts.removeEventListener('loadingdone', onLoadingDone);
    };
  }, [font, loadedAtFirstRender]);
  return version;
}
