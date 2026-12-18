import { coreColors, type BoardObject } from '@nook/shared';
import type { Layer as KonvaLayer } from 'konva/lib/Layer';
import { createRef } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Layer, Rect, Stage } from 'react-konva';
import { ObjectShape } from '@/canvas/ObjectShape';
import { pngSize, type ExportFrame } from './frame';

export interface PngOptions {
  /** Leave the paper background out. */
  transparent: boolean;
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error(`The browser could not encode a ${canvas.width}×${canvas.height} PNG`));
    }, 'image/png');
  });
}

/**
 * Draws every object into a PNG with the canvas's own shapes (`ObjectShape`, in full
 * detail), on a stage of its own that nobody sees: so the export doesn't depend on
 * where the board is panned or zoomed, and has none of the board's UI (grid,
 * selection, others' cursors and outlines). The layer is scaled to the PNG's pixels,
 * and only the frame is drawn, into a canvas of exactly the PNG's size.
 */
export async function renderPng(
  objects: readonly BoardObject[],
  frame: ExportFrame,
  options: PngOptions,
): Promise<Blob> {
  const size = pngSize(frame);
  const root = createRoot(document.createElement('div'));
  const layer = createRef<KonvaLayer>();
  try {
    flushSync(() =>
      root.render(
        <Stage width={1} height={1}>
          <Layer ref={layer} scaleX={size.scale} scaleY={size.scale} listening={false}>
            {!options.transparent && <Rect {...frame} fill={coreColors.paper} />}
            {objects.map((object) => (
              <ObjectShape key={object.id} object={object} detail />
            ))}
          </Layer>
        </Stage>,
      ),
    );
    if (!layer.current) throw new Error('The export stage did not mount');
    const canvas = layer.current.toCanvas({
      x: frame.x * size.scale,
      y: frame.y * size.scale,
      width: size.width,
      height: size.height,
      pixelRatio: 1,
    });
    try {
      return await toBlob(canvas);
    } finally {
      // Hand the bitmap back now: a big one counts against the browser's canvas memory.
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    root.unmount();
  }
}
