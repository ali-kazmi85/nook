import type { BoardObject } from '@nook/shared';
import type { CSSProperties } from 'react';
import { worldToScreen, type Camera } from '@/canvas/camera';
import { outlineTopRight } from '@/canvas/remoteOutline';
import type { RemoteEdit } from './remoteSelections';
import styles from './RemoteEditingTags.module.css';

interface RemoteEditingTagsProps {
  camera: Camera;
  edits: readonly RemoteEdit<BoardObject>[];
}

/**
 * "<Name> is editing" tags (RT-05, design system "Remote-editing badge"): above the
 * top-right corner of the outline (`RemoteSelectionLayer`) of each object someone else
 * is editing, turned with the object while the tag stays upright, in their color, one per
 * person. A DOM overlay like the cursors' name tags, so the text stays crisp at any zoom.
 */
export function RemoteEditingTags({ camera, edits }: RemoteEditingTagsProps) {
  if (edits.length === 0) return null;
  return (
    <div className={styles.layer} aria-hidden="true">
      {edits.map(({ object, editors }) => {
        const corner = worldToScreen(camera, outlineTopRight(object, camera.zoom));
        const style = { transform: `translate(${corner.x}px, ${corner.y}px)` };
        return (
          <div key={object.id} className={styles.anchor} style={style}>
            <div className={styles.tags}>
              {editors.map(({ participantId, name, color }) => (
                <span
                  key={participantId}
                  className={styles.tag}
                  style={{ '--tag-color': color } as CSSProperties}
                  data-remote-editing={name}
                >
                  <span className={styles.name}>{name}</span>
                  <span className={styles.verb}> is editing</span>
                </span>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
