import { coreColors } from '@nook/shared';
import type { Context } from 'konva/lib/Context';
import type { Shape as KonvaShape } from 'konva/lib/Shape';
import { useCallback } from 'react';
import { Layer, Shape } from 'react-konva';
import type { Camera, Size } from './camera';
import { gridLayout } from './grid';

/** Design system: dot grid in `--line` at ~60% opacity. */
const DOT_OPACITY = 0.6;

/**
 * The paper's dot grid, drawn in screen space for the visible region only, on its
 * own non-listening layer. It redraws only when the camera or the viewport changes,
 * and dots stay crisp because they are drawn at device resolution, never scaled.
 */
export function DotGrid({ camera, size }: { camera: Camera; size: Size }) {
  const draw = useCallback(
    (context: Context, shape: KonvaShape) => {
      const { step, originX, originY, columns, rows, radius } = gridLayout(camera, size);
      context.beginPath();
      for (let row = 0; row < rows; row++) {
        const y = originY + row * step;
        for (let column = 0; column < columns; column++) {
          const x = originX + column * step;
          context.moveTo(x + radius, y);
          context.arc(x, y, radius, 0, Math.PI * 2);
        }
      }
      context.fillShape(shape);
    },
    [camera, size],
  );

  return (
    <Layer listening={false}>
      <Shape
        sceneFunc={draw}
        fill={coreColors.line}
        opacity={DOT_OPACITY}
        perfectDrawEnabled={false}
        listening={false}
      />
    </Layer>
  );
}
