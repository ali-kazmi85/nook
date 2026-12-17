import { z } from 'zod';
import { validateDisplayName } from './boardName';
import { participantColors } from './design';
import { MAX_OBJECTS, MAX_STROKE_POINTS } from './doc/limits';
import { INK_COLORS, pressureSchema } from './doc/schema';

/**
 * Largest presence (awareness) state one participant may publish, as JSON bytes.
 * Room for a selection of every object on a full board (5,000 ids), or a stroke in
 * progress at its full 2,000 points with pressure.
 */
export const MAX_PRESENCE_STATE_BYTES = 128 * 1024;

const objectId = z.string().min(1).max(64);

/** The objects a participant has selected (RT-05). */
export const selectionSchema = z.array(objectId).max(MAX_OBJECTS);

/** The object whose text a participant is editing, or null (RT-05). */
export const editingSchema = objectId.nullable();

/** A tab's participant id (PRD 3.4): one person in two tabs of a board shares it. */
export const participantIdSchema = z.string().regex(/^[\w-]{1,64}$/);

/**
 * Colors come from the participant palette only: they are painted as CSS backgrounds,
 * so a free-form value could carry `url(...)` and make every viewer fetch it.
 */
export const participantColorSchema = z.enum(participantColors);

export type ParticipantColor = z.infer<typeof participantColorSchema>;

/**
 * A display name exactly as `validateDisplayName` leaves it (ADR-007): 1–32 characters,
 * trimmed, with no control, invisible or bidi characters. Anything else on the wire
 * came from a client that skipped the check, and isn't shown or relayed.
 */
const displayNameSchema = z.string().refine((name) => {
  const result = validateDisplayName(name);
  return result.ok && result.name === name;
}, 'unsanitized display name');

/** Who a presence state belongs to. A state without all three isn't shown as a participant. */
export const participantIdentitySchema = z.object({
  participantId: participantIdSchema,
  name: displayNameSchema,
  color: participantColorSchema,
});

export type ParticipantIdentity = z.infer<typeof participantIdentitySchema>;

/** Where a participant's pointer is on the board, in world coordinates. */
export const cursorSchema = z.object({ x: z.number(), y: z.number() });

/**
 * A stroke still being drawn, broadcast so others watch it appear (AC-04). Points are
 * flat world coordinates; the stroke becomes a board object only when the pen lifts.
 */
export const drawingSchema = z
  .object({
    points: z
      .array(z.number())
      .min(2)
      .max(MAX_STROKE_POINTS * 2)
      .refine((points) => points.length % 2 === 0, 'points must be x/y pairs'),
    pressure: pressureSchema.optional(),
    color: z.enum(INK_COLORS),
    width: z.number().positive().max(100),
  })
  .refine(
    (drawing) =>
      drawing.pressure === undefined || drawing.pressure.length * 2 === drawing.points.length,
    'pressure needs one value per point',
  );

export type Drawing = z.infer<typeof drawingSchema>;

/**
 * A participant's presence (PRD 4.4): ephemeral, relayed by the gateway and never
 * persisted. Known fields are typed; others are allowed so presence features can
 * grow, and the byte cap bounds the whole state.
 */
export const presenceStateSchema = z.looseObject({
  participantId: participantIdSchema.optional(),
  name: displayNameSchema.optional(),
  color: participantColorSchema.optional(),
  /** Null while the pointer is off the canvas (RT-03). */
  cursor: cursorSchema.nullable().optional(),
  selection: selectionSchema.optional(),
  editing: editingSchema.optional(),
  drawing: drawingSchema.nullable().optional(),
});

export type PresenceState = z.infer<typeof presenceStateSchema>;

/**
 * Parses one awareness state as sent on the wire (JSON). `null` means the
 * participant left. Returns undefined for anything invalid or over the size cap.
 */
export function parsePresenceState(json: string): PresenceState | null | undefined {
  if (new TextEncoder().encode(json).byteLength > MAX_PRESENCE_STATE_BYTES) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (value === null) return null;
  const result = presenceStateSchema.safeParse(value);
  return result.success ? result.data : undefined;
}
