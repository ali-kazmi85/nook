import { MAX_TEXT_LENGTH, type BoardObjectOf } from '@nook/shared';
import { useEffect, useRef, type KeyboardEvent } from 'react';
import type * as Y from 'yjs';
import { overlayTransform, type Camera } from './camera';
import { TextBinding } from './textBinding';
import styles from './NoteEditor.module.css';

export type StopEditingReason = 'escape' | 'blur';

export interface NoteEditorProps {
  doc: Y.Doc;
  note: BoardObjectOf<'sticky'>;
  camera: Camera;
  onStop(reason: StopEditingReason): void;
}

/**
 * In-place editor for a note's text (T12): a textarea over the note, following the
 * camera and the note's rotation, bound to the note's Y.Text. Escape or leaving it
 * (click outside, Tab) ends editing.
 */
export function NoteEditor({ doc, note, camera, onStop }: NoteEditorProps) {
  const field = useRef<HTMLTextAreaElement>(null);
  const binding = useRef<TextBinding | null>(null);

  useEffect(() => {
    const element = field.current;
    if (!element) return;
    const bound = new TextBinding(doc, note.id, element);
    binding.current = bound;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
    return () => {
      bound.destroy();
      binding.current = null;
    };
  }, [doc, note.id]);

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Escape inside an IME composition cancels the composition, not the editing.
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    onStop('escape');
  }

  return (
    <textarea
      ref={field}
      className={styles.editor}
      aria-label="Note text"
      maxLength={MAX_TEXT_LENGTH}
      style={{
        width: note.w,
        height: note.h,
        fontSize: note.fontSize,
        transform: overlayTransform(camera, note),
      }}
      onInput={() => binding.current?.input()}
      onCompositionStart={() => binding.current?.compositionStart()}
      onCompositionEnd={() => binding.current?.compositionEnd()}
      onKeyDown={onKeyDown}
      onBlur={() => onStop('blur')}
    />
  );
}
