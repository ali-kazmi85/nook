import { z } from 'zod';
import { DISPLAY_NAME_MAX_LENGTH } from './boardName';
import { MAX_OBJECTS } from './doc/limits';

/**
 * Largest presence (awareness) state one participant may publish, as JSON bytes.
 * Room for a selection of every object on a full board (5,000 ids).
 */
export const MAX_PRESENCE_STATE_BYTES = 128 * 1024;

const objectId = z.string().min(1).max(64);

/**
 * A participant's presence (PRD 4.4): ephemeral, relayed by the gateway and never
 * persisted. Known fields are typed; others are allowed so presence features can
 * grow, and the byte cap bounds the whole state.
 */
export const presenceStateSchema = z.looseObject({
  name: z
    .string()
    .min(1)
    .refine((name) => [...name].length <= DISPLAY_NAME_MAX_LENGTH)
    .optional(),
  color: z.string().max(32).optional(),
  cursor: z.object({ x: z.number(), y: z.number() }).nullable().optional(),
  selection: z.array(objectId).max(MAX_OBJECTS).optional(),
  editing: objectId.nullable().optional(),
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
