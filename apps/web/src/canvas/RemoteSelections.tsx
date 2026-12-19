import type { BoardObject } from '@nook/shared';
import { Group, Rect } from 'react-konva';
import type { RemoteOutline } from '@/presence/remoteSelections';
import { outlineBox } from './remoteOutline';

/** Design system, "Remote-editing badge": a 2px outline in the participant's color. */
const OUTLINE_WIDTH = 2;
const OUTLINE_RADIUS = 6;

interface RemoteSelectionsProps {
  zoom: number;
  outlines: readonly RemoteOutline<BoardObject>[];
}

/**
 * Others' selections (RT-05): each object someone else has selected or is editing,
 * outlined in their color around its turned box. In world coordinates, on the overlay
 * layer (`OverlayLayer`) over the drafts, and nothing at all while nobody has anything
 * selected.
 */
export function RemoteSelections({ zoom, outlines }: RemoteSelectionsProps) {
  if (outlines.length === 0) return null;
  return (
    <Group name="remote-selections" listening={false}>
      {outlines.map(({ key, object, color }) => (
        <Rect
          key={key}
          {...outlineBox(object, zoom)}
          cornerRadius={OUTLINE_RADIUS / zoom}
          stroke={color}
          strokeWidth={OUTLINE_WIDTH}
          strokeScaleEnabled={false}
          listening={false}
        />
      ))}
    </Group>
  );
}
