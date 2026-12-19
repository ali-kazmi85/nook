import type { BoardObject } from '@nook/shared';
import { Layer } from 'react-konva';
import type { RemoteOutline } from '@/presence/remoteSelections';
import type { Camera } from './camera';
import { Drafts, type DraftsProps } from './Drafts';
import { RemoteSelections } from './RemoteSelections';

interface OverlayLayerProps extends DraftsProps {
  camera: Camera;
  outlines: readonly RemoteOutline<BoardObject>[];
}

/**
 * What is drawn over the board's objects and under this participant's selection
 * handles: strokes and shapes still being drawn, then others' selection outlines. One
 * layer for both keeps the stage within Konva's recommended five layers (issue 177). It stays
 * mounted while empty: adding or removing a layer makes react-konva redraw the whole
 * stage, every object included, each time someone starts or ends a stroke.
 */
export function OverlayLayer({ camera, outlines, ...drafts }: OverlayLayerProps) {
  return (
    <Layer
      name="overlays"
      x={camera.x}
      y={camera.y}
      scaleX={camera.zoom}
      scaleY={camera.zoom}
      listening={false}
    >
      <Drafts {...drafts} />
      <RemoteSelections zoom={camera.zoom} outlines={outlines} />
    </Layer>
  );
}
