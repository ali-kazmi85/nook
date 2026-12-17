import type { BoardObject } from '@nook/shared';
import { Layer, Rect } from 'react-konva';
import type { RemoteOutline } from '@/presence/remoteSelections';
import type { Camera } from './camera';
import { proxyBox } from './transform';

/** Design system, "Remote-editing badge": a 2px outline in the participant's color. */
const OUTLINE_WIDTH = 2;
/** Screen pixels between an object and the outline around it, as in 02-board-active.png. */
const OUTLINE_GAP = 4;
const OUTLINE_RADIUS = 6;

interface RemoteSelectionLayerProps {
  camera: Camera;
  outlines: readonly RemoteOutline<BoardObject>[];
}

/**
 * Others' selections (RT-05): each object someone else has selected or is editing,
 * outlined in their color around its turned box. A layer of its own, under this
 * participant's selection handles, and none at all while nobody has anything selected.
 */
export function RemoteSelectionLayer({ camera, outlines }: RemoteSelectionLayerProps) {
  if (outlines.length === 0) return null;
  const gap = OUTLINE_GAP / camera.zoom;
  return (
    <Layer
      name="remote-selections"
      x={camera.x}
      y={camera.y}
      scaleX={camera.zoom}
      scaleY={camera.zoom}
      listening={false}
    >
      {outlines.map(({ key, object, color }) => {
        const box = proxyBox(object);
        return (
          <Rect
            key={key}
            x={box.x}
            y={box.y}
            rotation={box.rotation}
            offsetX={box.offsetX + gap}
            offsetY={box.offsetY + gap}
            width={box.width + gap * 2}
            height={box.height + gap * 2}
            cornerRadius={OUTLINE_RADIUS / camera.zoom}
            stroke={color}
            strokeWidth={OUTLINE_WIDTH}
            strokeScaleEnabled={false}
            listening={false}
          />
        );
      })}
    </Layer>
  );
}
