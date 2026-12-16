import {
  BoardDocError,
  MAX_TEXT_LENGTH,
  TEXT_OBJECT_TYPES,
  updateObject,
  type BoardObject,
  type BoardObjectOf,
} from '@nook/shared';
import { useEffect, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import type * as Y from 'yjs';
import { overlayTransform, type Camera } from './camera';
import { INK_CSS } from './inkCss';
import { TextBinding } from './textBinding';
import { LABEL_FONT_SIZE, LABEL_LINE_HEIGHT, LABEL_PADDING, TEXT_LINE_HEIGHT } from './textMetrics';
import styles from './TextEditor.module.css';

export type StopEditingReason = 'escape' | 'blur';

/** Objects whose text is edited in place. */
export type EditableObject = BoardObjectOf<'sticky' | 'text' | 'rect' | 'ellipse'>;

export function isEditable(object: BoardObject): object is EditableObject {
  return TEXT_OBJECT_TYPES.has(object.type);
}

export interface TextEditorProps {
  doc: Y.Doc;
  object: EditableObject;
  camera: Camera;
  onStop(reason: StopEditingReason): void;
  /** Growing a text box to fit its text was refused by the doc. */
  onError(error: BoardDocError): void;
}

const LABELS: Record<EditableObject['type'], string> = {
  sticky: 'Note text',
  text: 'Text',
  rect: 'Shape label',
  ellipse: 'Shape label',
};

/** The field's own style: metrics that match how `ObjectShape` draws the text. */
function fieldStyle(object: EditableObject): CSSProperties {
  switch (object.type) {
    case 'sticky':
      return { width: object.w, height: object.h, fontSize: object.fontSize };
    case 'text':
      return {
        width: object.w,
        fontSize: object.fontSize,
        lineHeight: TEXT_LINE_HEIGHT,
        color: INK_CSS[object.color],
      };
    case 'rect':
    case 'ellipse':
      return {
        fontSize: LABEL_FONT_SIZE,
        lineHeight: LABEL_LINE_HEIGHT,
        color: object.dashed ? 'var(--muted-ink)' : 'var(--ink)',
      };
  }
}

/**
 * In-place editor for an object's text (T12, T16): a textarea over the object, following
 * the camera and its rotation, bound to its Y.Text. Notes are edited in their box; text
 * boxes grow with their text (and their height in the doc follows); shape labels stay
 * centred in their shape. Escape or leaving it (click outside, Tab) ends editing.
 */
export function TextEditor({ doc, object, camera, onStop, onError }: TextEditorProps) {
  const field = useRef<HTMLTextAreaElement>(null);
  const binding = useRef<TextBinding | null>(null);
  const latest = useRef({ doc, object, onError });
  useEffect(() => {
    latest.current = { doc, object, onError };
  });

  // A layout effect, so the field holds the text before it is sized below.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    const bound = new TextBinding(doc, object.id, element);
    binding.current = bound;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
    return () => {
      bound.destroy();
      binding.current = null;
    };
  }, [doc, object.id]);

  const grows = object.type !== 'sticky';
  const { text } = object;
  const width = object.w;
  const fontSize = 'fontSize' in object ? object.fontSize : LABEL_FONT_SIZE;
  // Sized to the text after every change, wherever it came from (typing, a peer, undo).
  useLayoutEffect(() => {
    const element = field.current;
    if (!element || !grows) return;
    element.style.height = '0';
    const needed = element.scrollHeight;
    element.style.height = `${needed}px`;
    const { doc: target, object: current, onError: fail } = latest.current;
    if (current.type !== 'text' || Math.abs(current.h - needed) < 0.5) return;
    try {
      updateObject(target, current.id, { h: needed });
    } catch (error) {
      if (!(error instanceof BoardDocError)) throw error;
      fail(error);
    }
  }, [grows, text, width, fontSize]);

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Escape inside an IME composition cancels the composition, not the editing.
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    onStop('escape');
  }

  const transform = overlayTransform(camera, object);
  const isLabel = object.type === 'rect' || object.type === 'ellipse';
  const textarea = (
    <textarea
      ref={field}
      className={styles[object.type === 'ellipse' ? 'rect' : object.type]}
      aria-label={LABELS[object.type]}
      maxLength={MAX_TEXT_LENGTH}
      rows={1}
      style={isLabel ? fieldStyle(object) : { ...fieldStyle(object), transform }}
      onInput={() => binding.current?.input()}
      onCompositionStart={() => binding.current?.compositionStart()}
      onCompositionEnd={() => binding.current?.compositionEnd()}
      onKeyDown={onKeyDown}
      onBlur={() => onStop('blur')}
    />
  );
  if (!isLabel) return textarea;
  return (
    <div
      className={styles.labelBox}
      style={{ width: object.w, height: object.h, padding: LABEL_PADDING, transform }}
    >
      {textarea}
    </div>
  );
}
