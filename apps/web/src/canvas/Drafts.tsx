import type { Drawing, NewBoardObject } from '@nook/shared';
import { Group } from 'react-konva';
import type { RemoteDrawing } from './drawingPresence';
import { ObjectShape } from './ObjectShape';
import { DrawingShape } from './StrokeShape';

export interface DraftsProps {
  draft: Drawing | null;
  remote: readonly RemoteDrawing[];
  /** The shape or arrow this participant is dragging out, not yet on the board. */
  shape: NewBoardObject | null;
}

function hasDrafts({ draft, remote, shape }: DraftsProps): boolean {
  return draft !== null || shape !== null || remote.length > 0;
}

/**
 * Strokes still being drawn: others' (remote presence, in their participant colors) under
 * this participant's own, and the shape this participant is dragging out. In world
 * coordinates, on the overlay layer (`OverlayLayer`), so redrawing on every pointer move
 * leaves the objects' canvases alone.
 */
export function Drafts(props: DraftsProps) {
  if (!hasDrafts(props)) return null;
  const { draft, remote, shape } = props;
  return (
    <Group name="drafts" listening={false}>
      {remote.map(({ clientId, drawing, color }) => (
        <DrawingShape key={clientId} drawing={drawing} fill={color ?? undefined} />
      ))}
      {draft && <DrawingShape drawing={draft} />}
      {shape && <ObjectShape object={{ ...shape, id: 'draft', z: 'a0' }} detail />}
    </Group>
  );
}
