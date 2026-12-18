import { coreColors, noteColors, type BoardObject, type BoardObjectOf } from '@nook/shared';
import { arrowheadPoints } from '@/canvas/arrowhead';
import { inkHex } from '@/canvas/inkHex';
import {
  labelText,
  NOTE_RADIUS,
  NOTE_SHADOW,
  noteText,
  SEGMENT_DASH,
  SHAPE_DASH,
  SHAPE_RADIUS,
  SHAPE_STROKE,
  shapeColors,
  textObjectText,
  type TextStyle,
} from '@/canvas/objectStyle';
import { strokeOutline } from '@/canvas/strokeOutline';
import type { ExportFrame } from './frame';

/**
 * The board as an SVG document, built from the doc's objects (not a raster of the
 * canvas): rects, ellipses and paths, with text as real `<text>`. Each object is one
 * `<g data-type="…">`, drawn the way `ObjectShape` draws it on the canvas.
 */

/** One line of laid-out text, in its object's coordinates; `y` is the baseline. */
export interface TextLine {
  text: string;
  x: number;
  y: number;
}

export interface TextLayout {
  /** `middle` when each line's `x` is its centre, `start` when it is its left edge. */
  anchor: 'start' | 'middle';
  lines: TextLine[];
}

export interface SvgOptions {
  frame: ExportFrame;
  /** Wraps text the way the canvas does (`textLayout.ts`). */
  layoutText(style: TextStyle): TextLayout;
  /** `@font-face` rules embedding the fonts the text uses, or ''. */
  fontFaces: string;
}

/** Konva's shadow blur is about twice an SVG blur's standard deviation. */
const SHADOW_DEVIATION = NOTE_SHADOW.blur / 2;
/** How far a note's shadow can reach past it on any side: its offset plus 3σ of blur. */
export const NOTE_SHADOW_MARGIN = Math.ceil(Math.abs(NOTE_SHADOW.offsetY) + 3 * SHADOW_DEVIATION);

/**
 * One shadow filter per note size, its region the note plus the shadow's reach in the
 * note's own units, so no note's shadow is clipped however small, tall or wide it is.
 */
function shadowId(object: BoardObjectOf<'sticky'>): string {
  return `nook-note-shadow-${num(object.w)}x${num(object.h)}`.replace(/\./g, '_');
}

// XML 1.0 can't hold these at all, escaped or not: C0 controls other than tab, newline
// and carriage return, unpaired surrogates, and U+FFFE/U+FFFF.
const NOT_XML =
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

/**
 * Text safe in XML content and in double-quoted attribute values: escaped, and
 * impossible characters replaced.
 */
export function escapeXml(value: string): string {
  return value.replace(NOT_XML, '�').replace(/[&<>"]/g, (char) => ENTITIES[char] ?? char);
}

/** A coordinate, to 0.01 of a world unit. */
function num(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(rounded === 0 ? 0 : rounded);
}

function attrs(values: Record<string, string | number | undefined>): string {
  return Object.entries(values)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(
      ([name, value]) => ` ${name}="${typeof value === 'number' ? num(value) : escapeXml(value)}"`,
    )
    .join('');
}

/** Konva's placement: translate to `x`/`y`, then rotate in degrees around that point. */
function group(object: BoardObject, content: string): string {
  const rotate = object.rotation === 0 ? '' : ` rotate(${num(object.rotation)})`;
  const transform = `translate(${num(object.x)} ${num(object.y)})${rotate}`;
  return `<g${attrs({ 'data-type': object.type, transform })}>${content}</g>`;
}

function pathData(points: readonly number[], closed: boolean): string {
  const parts: string[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    parts.push(`${i === 0 ? 'M' : 'L'}${num(points[i] ?? 0)} ${num(points[i + 1] ?? 0)}`);
  }
  return parts.join(' ') + (closed && parts.length > 0 ? ' Z' : '');
}

function text(style: TextStyle, options: SvgOptions): string {
  if (style.text === '') return '';
  const layout = options.layoutText(style);
  const lines = layout.lines
    .filter((line) => line.text !== '')
    .map((line) => `<tspan${attrs({ x: line.x, y: line.y })}>${escapeXml(line.text)}</tspan>`);
  if (lines.length === 0) return '';
  const head = attrs({
    'font-family': "'Inter Variable', Inter, system-ui, sans-serif",
    'font-size': style.fontSize,
    'font-weight': style.fontStyle ?? '400',
    fill: style.fill,
    'text-anchor': layout.anchor === 'middle' ? 'middle' : undefined,
  });
  return `<text${head} xml:space="preserve">${lines.join('')}</text>`;
}

function sticky(object: BoardObjectOf<'sticky'>, options: SvgOptions): string {
  const note = attrs({
    width: object.w,
    height: object.h,
    rx: NOTE_RADIUS,
    fill: noteColors[object.color],
    filter: `url(#${shadowId(object)})`,
  });
  return `<rect${note}/>${text(noteText(object), options)}`;
}

function shape(object: BoardObjectOf<'rect' | 'ellipse'>, options: SvgOptions): string {
  const outline = {
    fill: coreColors.surface,
    stroke: shapeColors(object).outline,
    'stroke-width': SHAPE_STROKE,
    'stroke-dasharray': object.dashed ? SHAPE_DASH.join(' ') : undefined,
  };
  const body =
    object.type === 'rect'
      ? `<rect${attrs({ width: object.w, height: object.h, rx: SHAPE_RADIUS, ...outline })}/>`
      : `<ellipse${attrs({ cx: object.w / 2, cy: object.h / 2, rx: object.w / 2, ry: object.h / 2, ...outline })}/>`;
  return body + text(labelText(object), options);
}

function segment(object: BoardObjectOf<'line' | 'arrow'>): string {
  const stroke = {
    fill: 'none',
    stroke: inkHex[object.color],
    'stroke-width': SHAPE_STROKE,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  };
  const dash = object.dashed ? SEGMENT_DASH.join(' ') : undefined;
  const shaft = `<path${attrs({ d: pathData(object.points, false), ...stroke, 'stroke-dasharray': dash })}/>`;
  if (object.type === 'line') return shaft;
  // Open chevrons, solid even on a dashed arrow, as on the canvas.
  const heads = [
    object.startArrowhead ? arrowheadPoints(object.points, 'start') : null,
    object.endArrowhead ? arrowheadPoints(object.points, 'end') : null,
  ]
    .filter((head) => head !== null)
    .map((head) => `<path${attrs({ d: pathData(head, false), ...stroke })}/>`);
  return shaft + heads.join('');
}

function stroke(object: BoardObjectOf<'stroke'>): string {
  const outline = strokeOutline(object.points, object.pressure, object.width, true);
  if (outline.length < 2) return '';
  return `<path${attrs({ d: pathData(outline, true), fill: inkHex[object.color] })}/>`;
}

function objectSvg(object: BoardObject, options: SvgOptions): string {
  switch (object.type) {
    case 'sticky':
      return group(object, sticky(object, options));
    case 'text':
      return group(object, text(textObjectText(object), options));
    case 'rect':
    case 'ellipse':
      return group(object, shape(object, options));
    case 'line':
    case 'arrow':
      return group(object, segment(object));
    case 'stroke':
      return group(object, stroke(object));
  }
}

function defs(objects: readonly BoardObject[], fontFaces: string): string {
  const parts: string[] = [];
  if (fontFaces !== '') parts.push(`<style>${escapeXml(fontFaces)}</style>`);
  const shadow = attrs({
    dx: 0,
    dy: NOTE_SHADOW.offsetY,
    stdDeviation: SHADOW_DEVIATION,
    'flood-color': NOTE_SHADOW.color,
    'flood-opacity': NOTE_SHADOW.opacity,
  });
  const filters = new Map<string, string>();
  for (const object of objects) {
    if (object.type !== 'sticky') continue;
    const id = shadowId(object);
    if (filters.has(id)) continue;
    const region = attrs({
      id,
      filterUnits: 'userSpaceOnUse',
      x: -NOTE_SHADOW_MARGIN,
      y: -NOTE_SHADOW_MARGIN,
      width: object.w + 2 * NOTE_SHADOW_MARGIN,
      height: object.h + 2 * NOTE_SHADOW_MARGIN,
    });
    filters.set(id, `<filter${region}><feDropShadow${shadow}/></filter>`);
  }
  parts.push(...filters.values());
  return parts.length > 0 ? `<defs>${parts.join('')}</defs>` : '';
}

/** The whole board as a standalone SVG document, on the paper background. */
export function boardSvg(objects: readonly BoardObject[], options: SvgOptions): string {
  const { frame } = options;
  const root = attrs({
    xmlns: 'http://www.w3.org/2000/svg',
    width: frame.width,
    height: frame.height,
    viewBox: `${frame.x} ${frame.y} ${frame.width} ${frame.height}`,
  });
  const background = attrs({ 'data-role': 'background', ...frame, fill: coreColors.paper });
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg${root}>`,
    defs(objects, options.fontFaces),
    `<rect${background}/>`,
    ...objects.map((object) => objectSvg(object, options)),
    '</svg>',
  ];
  return `${lines.filter((line) => line !== '').join('\n')}\n`;
}
