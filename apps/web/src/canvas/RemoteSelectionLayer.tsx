import type { BoardObject } from '@nook/shared';
import { Layer, Rect } from 'react-konva';
import type { RemoteOutline } from '@/presence/remoteSelections';
import type { Camera } from './camera';
import { outlineBox } from './remoteOutline';

/** Design system, "Remote-editing badge": a 2px outline in the participant's color. */
const OUTLINE_WIDTH = 2;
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
        return (
          <Rect
            key={key}
            {...outlineBox(object, camera.zoom)}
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
