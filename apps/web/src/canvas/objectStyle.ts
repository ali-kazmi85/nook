import { coreColors, radii, type BoardObjectOf } from '@nook/shared';
import { inkHex } from './inkHex';
import { LABEL_FONT_SIZE, LABEL_LINE_HEIGHT, LABEL_PADDING, TEXT_LINE_HEIGHT } from './textMetrics';

/**
 * How board objects look: shared by the canvas (`ObjectShape`) and the exports
 * (`export/`), so a PNG or SVG draws every object the way the canvas does.
 */

export const UI_FONT = 'Inter Variable, system-ui, sans-serif';
export const NOTE_PADDING = 20;
export const NOTE_RADIUS = radii.note;
export const SHAPE_RADIUS = radii.shape;
export const SHAPE_STROKE = 2;
/** Dash patterns measured from 02-board-active.png: the "Reconnect" box and its arrow. */
export const SHAPE_DASH: readonly number[] = [5, 4];
export const SEGMENT_DASH: readonly number[] = [6, 5];
/** The note's soft drop shadow (`--shadow-note`). */
export const NOTE_SHADOW = { color: coreColors.ink, opacity: 0.1, blur: 12, offsetY: 4 } as const;

/**
 * Outline and label colors of a box shape. A dashed shape in ink is drawn in muted ink,
 * like the "Reconnect" box in 02-board-active.png, which reads as tentative.
 */
export function shapeColors(object: BoardObjectOf<'rect' | 'ellipse'>) {
  return {
    outline: object.dashed && object.color === 'ink' ? coreColors.mutedInk : inkHex[object.color],
    label: object.dashed ? coreColors.mutedInk : coreColors.ink,
  };
}

/** A Konva text node's layout, relative to its object's `x`/`y` and rotation. */
export interface TextStyle {
  x: number;
  y: number;
  width: number;
  height?: number;
  text: string;
  fontFamily: string;
  fontSize: number;
  fontStyle?: string;
  lineHeight: number;
  fill: string;
  align?: 'left' | 'center';
  verticalAlign?: 'top' | 'middle';
  padding?: number;
  ellipsis?: boolean;
}

/** A note's text: wrapped inside the padding, cut short with an ellipsis. */
export function noteText(object: BoardObjectOf<'sticky'>): TextStyle {
  return {
    x: NOTE_PADDING,
    y: NOTE_PADDING,
    width: Math.max(object.w - NOTE_PADDING * 2, 1),
    height: Math.max(object.h - NOTE_PADDING * 2, 1),
    text: object.text,
    fontFamily: UI_FONT,
    fontSize: object.fontSize,
    lineHeight: 1.4,
    fill: coreColors.ink,
    ellipsis: true,
  };
}

/** A shape's label: Inter 500, centred in the box. */
export function labelText(object: BoardObjectOf<'rect' | 'ellipse'>): TextStyle {
  return {
    x: 0,
    y: 0,
    width: object.w,
    height: object.h,
    text: object.text,
    align: 'center',
    verticalAlign: 'middle',
    fontFamily: UI_FONT,
    fontSize: LABEL_FONT_SIZE,
    fontStyle: '500',
    lineHeight: LABEL_LINE_HEIGHT,
    fill: shapeColors(object).label,
    padding: LABEL_PADDING,
  };
}

/** A text object: wrapped to its width, as tall as its lines. */
export function textObjectText(object: BoardObjectOf<'text'>): TextStyle {
  return {
    x: 0,
    y: 0,
    width: object.w,
    text: object.text,
    fontFamily: UI_FONT,
    fontSize: object.fontSize,
    lineHeight: TEXT_LINE_HEIGHT,
    fill: inkHex[object.color],
  };
}
