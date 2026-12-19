import type { Page } from '@playwright/test';

/**
 * The board's objects are drawn on two Konva layers (#177), both named `objects`: the
 * settled one, then the live one (recently changed objects) over it. These read them
 * as one, the way they show on screen.
 */

interface KonvaNode {
  getAttrs(): Record<string, unknown>;
  name(): string;
  find(selector: string): KonvaNode[];
  getNativeCanvasElement(): HTMLCanvasElement;
  on(event: string, handler: () => void): void;
}
export type ObjectLayersWindow = Window & {
  Konva: { stages: { find(selector: string): KonvaNode[] }[] };
  __layerDraws?: Record<string, number>;
};

/**
 * RGBA of a pixel of the object layers composited (live over settled), in board
 * coordinates: the dot grid and the overlays aren't in it.
 */
export function objectPixel(page: Page, x: number, y: number): Promise<number[]> {
  return page.evaluate(
    ([px, py]) => {
      const layers = (window as unknown as ObjectLayersWindow).Konva.stages[0]?.find('.objects');
      const first = layers?.[0]?.getNativeCanvasElement();
      if (!layers || !first) throw new Error('no objects layer');
      const ratio = first.width / first.getBoundingClientRect().width;
      const composite = document.createElement('canvas');
      composite.width = first.width;
      composite.height = first.height;
      const context = composite.getContext('2d');
      if (!context) throw new Error('no 2D context');
      for (const layer of layers) context.drawImage(layer.getNativeCanvasElement(), 0, 0);
      return [...context.getImageData(px * ratio, py * ratio, 1, 1).data];
    },
    [x, y] as const,
  );
}

/** Starts counting how often each object layer draws (`settled`, `live`). */
export function countLayerDraws(page: Page): Promise<void> {
  return page.evaluate(() => {
    const win = window as unknown as ObjectLayersWindow;
    const counts: Record<string, number> = { settled: 0, live: 0 };
    win.__layerDraws = counts;
    for (const layer of win.Konva.stages[0]?.find('.objects') ?? []) {
      const band = layer.name().includes('live') ? 'live' : 'settled';
      layer.on('draw', () => {
        counts[band] = (counts[band] ?? 0) + 1;
      });
    }
  });
}

/** Draws of each object layer since `countLayerDraws`. */
export function layerDraws(page: Page): Promise<{ settled: number; live: number }> {
  return page.evaluate(() => {
    const counts = (window as unknown as ObjectLayersWindow).__layerDraws;
    if (!counts) throw new Error('countLayerDraws first');
    return { settled: counts.settled ?? 0, live: counts.live ?? 0 };
  });
}

/** How many Konva nodes of a class (e.g. `Line`) each object layer holds. */
export function layerShapes(
  page: Page,
  className: string,
): Promise<{ settled: number; live: number }> {
  return page.evaluate((name) => {
    const layers =
      (window as unknown as ObjectLayersWindow).Konva.stages[0]?.find('.objects') ?? [];
    const count = (band: string) =>
      layers
        .filter((layer) => layer.name().includes(band))
        .reduce((sum, layer) => sum + layer.find(name).length, 0);
    return { settled: count('settled'), live: count('live') };
  }, className);
}

/** How many layers the stage holds. */
export function layerCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      (
        window as unknown as { Konva: { stages: { getLayers(): unknown[] }[] } }
      ).Konva.stages[0]?.getLayers().length ?? 0,
  );
}
