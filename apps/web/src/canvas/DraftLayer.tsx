import type { Drawing } from '@nook/shared';
import { Layer } from 'react-konva';
import type { Camera } from './camera';
import type { RemoteDrawing } from './drawingPresence';
import { DrawingShape } from './StrokeShape';

interface DraftLayerProps {
  camera: Camera;
  draft: Drawing | null;
  remote: readonly RemoteDrawing[];
}

/**
 * Strokes still being drawn: others' (remote presence) under this participant's own.
 * A layer of its own, so redrawing a stroke on every pointer move leaves the object
 * layer's canvas alone.
 */
export function DraftLayer({ camera, draft, remote }: DraftLayerProps) {
  if (!draft && remote.length === 0) return null;
  return (
    <Layer
      name="drafts"
      x={camera.x}
      y={camera.y}
      scaleX={camera.zoom}
      scaleY={camera.zoom}
      listening={false}
    >
      {remote.map(({ clientId, drawing }) => (
        <DrawingShape key={clientId} drawing={drawing} />
      ))}
      {draft && <DrawingShape drawing={draft} />}
    </Layer>
  );
}
