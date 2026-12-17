import type { Drawing, NewBoardObject } from '@nook/shared';
import { Layer } from 'react-konva';
import type { Camera } from './camera';
import type { RemoteDrawing } from './drawingPresence';
import { ObjectShape } from './ObjectShape';
import { DrawingShape } from './StrokeShape';

interface DraftLayerProps {
  camera: Camera;
  draft: Drawing | null;
  remote: readonly RemoteDrawing[];
  /** The shape or arrow this participant is dragging out, not yet on the board. */
  shape: NewBoardObject | null;
}

/**
 * Strokes still being drawn: others' (remote presence, in their participant colors) under
 * this participant's own, and the shape this participant is dragging out. A layer of its
 * own, so redrawing on every pointer move leaves the object layer's canvas alone.
 */
export function DraftLayer({ camera, draft, remote, shape }: DraftLayerProps) {
  if (!draft && !shape && remote.length === 0) return null;
  return (
    <Layer
      name="drafts"
      x={camera.x}
      y={camera.y}
      scaleX={camera.zoom}
      scaleY={camera.zoom}
      listening={false}
    >
      {remote.map(({ clientId, drawing, color }) => (
        <DrawingShape key={clientId} drawing={drawing} fill={color ?? undefined} />
      ))}
      {draft && <DrawingShape drawing={draft} />}
      {shape && <ObjectShape object={{ ...shape, id: 'draft', z: 'a0' }} detail />}
    </Layer>
  );
}
