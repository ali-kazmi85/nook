import { useEffect, useState } from 'react';

/**
 * Counts web-font loads, starting at 0. Konva measures and wraps text with whatever
 * font is loaded when a node is drawn, so text drawn before Inter arrives keeps the
 * fallback's line breaks; keying text nodes on this redraws them once fonts load.
 */
export function useFontsVersion(font: string): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const fonts = document.fonts;
    let active = true;
    const bump = () => {
      if (active) setVersion((current) => current + 1);
    };
    fonts.addEventListener('loadingdone', bump);
    if (!fonts.check(font)) {
      void fonts
        .load(font)
        .then(() => fonts.ready)
        .then(bump, () => undefined);
    }
    return () => {
      active = false;
      fonts.removeEventListener('loadingdone', bump);
    };
  }, [font]);
  return version;
}
