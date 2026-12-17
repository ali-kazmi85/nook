import {
  cursorSchema,
  drawingSchema,
  participantColorSchema,
  participantIdentitySchema,
  type Drawing,
  type ParticipantColor,
  type ParticipantIdentity,
} from '@nook/shared';
import type { Point } from '@/canvas/camera';

/** Someone's presence state, checked field by field (rule 5). Invalid fields are null. */
export interface ParsedState {
  identity: ParticipantIdentity | null;
  /** Their palette color, even before the rest of their identity is valid. */
  color: ParticipantColor | null;
  cursor: Point | null;
  drawing: Drawing | null;
}

const parsed = new WeakMap<object, ParsedState>();

function parse(state: Record<string, unknown>): ParsedState {
  const identity = participantIdentitySchema.safeParse(state);
  const color = participantColorSchema.safeParse(state.color);
  const cursor = cursorSchema.safeParse(state.cursor);
  const drawing = state.drawing == null ? null : drawingSchema.safeParse(state.drawing);
  return {
    identity: identity.success ? identity.data : null,
    color: color.success ? color.data : null,
    cursor: cursor.success ? cursor.data : null,
    drawing: drawing?.success ? drawing.data : null,
  };
}

/**
 * A presence state, parsed once. Awareness replaces a client's state object with every
 * update it receives, so caching by object parses each update once however many views
 * (participants, cursors, colors, live strokes) read it.
 */
export function parsedState(state: Record<string, unknown>): ParsedState {
  let result = parsed.get(state);
  if (!result) {
    result = parse(state);
    parsed.set(state, result);
  }
  return result;
}
