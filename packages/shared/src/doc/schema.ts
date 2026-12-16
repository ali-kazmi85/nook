import { generateKeyBetween } from 'fractional-indexing';
import { z } from 'zod';
import { noteColors, type NoteColor } from '../design';
import { MAX_STROKE_POINTS, MAX_TEXT_LENGTH } from './limits';

/**
 * Board objects as plain values (ADR-002). In the Y.Doc each object is a Y.Map
 * under `objects` keyed by id; `text` is a Y.Text there and a string here.
 */

/** Ink colors for text, shapes, lines and strokes. Hex values are mapped in the UI. */
export const INK_COLORS = ['ink', 'clay', 'sage', 'blue'] as const;
export type InkColor = (typeof INK_COLORS)[number];

export const OBJECT_TYPES = [
  'sticky',
  'text',
  'rect',
  'ellipse',
  'line',
  'arrow',
  'stroke',
] as const;
export type BoardObjectType = (typeof OBJECT_TYPES)[number];

/** Object types whose `text` prop is a Y.Text in the doc. */
export const TEXT_OBJECT_TYPES: ReadonlySet<BoardObjectType> = new Set([
  'sticky',
  'text',
  'rect',
  'ellipse',
]);

export const objectIdSchema = z.string().regex(/^[\w-]{1,64}$/);

const MAX_Z_LENGTH = 128;

function isOrderKey(value: string): boolean {
  try {
    generateKeyBetween(value, null);
    return true;
  } catch {
    return false;
  }
}

/** A `fractional-indexing` key. Lower sorts further back. */
export const zKeySchema = z
  .string()
  .regex(/^[0-9A-Za-z]+$/)
  .max(MAX_Z_LENGTH)
  .refine(isOrderKey, 'invalid order key');

const noteColorSchema = z.enum(Object.keys(noteColors) as [NoteColor, ...NoteColor[]]);
const inkColorSchema = z.enum(INK_COLORS);
const size = z.number().positive().max(100_000);
const textSchema = z.string().max(MAX_TEXT_LENGTH);
const fontSizeSchema = z.number().min(6).max(400);

/** Flat `[x0, y0, x1, y1, ...]` coordinates relative to the object's `x`/`y`. */
function pointsSchema(minPoints: number) {
  return z
    .array(z.number())
    .min(minPoints * 2)
    .max(MAX_STROKE_POINTS * 2)
    .refine((points) => points.length % 2 === 0, 'points must be x/y pairs');
}

const base = {
  id: objectIdSchema,
  x: z.number(),
  y: z.number(),
  rotation: z.number(),
  z: zKeySchema,
};

const box = { ...base, w: size, h: size };

const shape = {
  ...box,
  text: textSchema,
  color: inkColorSchema,
  dashed: z.boolean(),
};

const segment = {
  ...base,
  points: pointsSchema(2),
  color: inkColorSchema,
  dashed: z.boolean(),
};

export const stickySchema = z.strictObject({
  ...box,
  type: z.literal('sticky'),
  text: textSchema,
  color: noteColorSchema,
  fontSize: fontSizeSchema,
});

export const textObjectSchema = z.strictObject({
  ...box,
  type: z.literal('text'),
  text: textSchema,
  color: inkColorSchema,
  fontSize: fontSizeSchema,
});

export const rectSchema = z.strictObject({ ...shape, type: z.literal('rect') });

export const ellipseSchema = z.strictObject({ ...shape, type: z.literal('ellipse') });

export const lineSchema = z.strictObject({ ...segment, type: z.literal('line') });

export const arrowSchema = z.strictObject({
  ...segment,
  type: z.literal('arrow'),
  startArrowhead: z.boolean(),
  endArrowhead: z.boolean(),
});

/** Pen pressure per point, 0 to 1. Only for strokes drawn with a pressure-sensing pen. */
export const pressureSchema = z.array(z.number().min(0).max(1)).max(MAX_STROKE_POINTS);

export const strokeSchema = z
  .strictObject({
    ...base,
    type: z.literal('stroke'),
    points: pointsSchema(1),
    pressure: pressureSchema.optional(),
    color: inkColorSchema,
    width: z.number().positive().max(100),
  })
  .refine(
    (stroke) =>
      stroke.pressure === undefined || stroke.pressure.length * 2 === stroke.points.length,
    'pressure needs one value per point',
  );

export const boardObjectSchema = z.discriminatedUnion('type', [
  stickySchema,
  textObjectSchema,
  rectSchema,
  ellipseSchema,
  lineSchema,
  arrowSchema,
  strokeSchema,
]);

export type BoardObject = z.infer<typeof boardObjectSchema>;
export type BoardObjectOf<T extends BoardObjectType> = Extract<BoardObject, { type: T }>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type PropValue<T, K extends PropertyKey> = T extends Record<K, infer V> ? V : never;

/** Input to `createObject`: the id and z-order are assigned by the helper. */
export type NewBoardObject = DistributiveOmit<BoardObject, 'id' | 'z'>;

/**
 * Props `updateObject` may change. Text is edited through the object's Y.Text; stroke
 * pressure, like stroke points, is fixed once the stroke is drawn (ADR-002).
 */
export type PatchableKey = Exclude<
  KeysOfUnion<BoardObject>,
  'id' | 'type' | 'z' | 'text' | 'pressure'
>;

export type ObjectPatch = { [K in PatchableKey]?: PropValue<BoardObject, K> };

const patchableKeys = {
  x: true,
  y: true,
  w: true,
  h: true,
  rotation: true,
  color: true,
  fontSize: true,
  dashed: true,
  points: true,
  width: true,
  startArrowhead: true,
  endArrowhead: true,
} as const satisfies Record<PatchableKey, true>;

export function isPatchableKey(key: string): key is PatchableKey {
  return Object.hasOwn(patchableKeys, key);
}
