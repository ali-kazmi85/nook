import { coreColors, noteColors, type BoardObject, type BoardObjectOf } from '@nook/shared';
import { memo } from 'react';
import { Ellipse, Group, Line, Rect, Text } from 'react-konva';
import { arrowheadPoints } from './arrowhead';
import { inkHex } from './inkHex';
import { coarsePoints } from './lod';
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
} from './objectStyle';
import { fast, StrokeShape } from './StrokeShape';

/** The font notes are drawn in, as a CSS font shorthand for `document.fonts`. */
export const NOTE_FONT = "400 16px 'Inter Variable'";
const SOLID: number[] = [];
const SHAPE_DASH_PATTERN = [...SHAPE_DASH];
const SEGMENT_DASH_PATTERN = [...SEGMENT_DASH];

interface StickyProps {
  object: BoardObjectOf<'sticky'>;
  detail: boolean;
  /** The note's text is open in the editor overlay, which draws it instead. */
  editing: boolean;
  textKey: number;
}

function Sticky({ object, detail, editing, textKey }: StickyProps) {
  if (!detail) {
    // Zoomed out: one flat node, no group, shadow, text or (sub-pixel) rounded corners.
    return (
      <Rect
        x={object.x}
        y={object.y}
        rotation={object.rotation}
        width={object.w}
        height={object.h}
        fill={noteColors[object.color]}
        {...fast}
      />
    );
  }
  return (
    <Group x={object.x} y={object.y} rotation={object.rotation} {...fast}>
      <Rect
        width={object.w}
        height={object.h}
        fill={noteColors[object.color]}
        cornerRadius={NOTE_RADIUS}
        shadowColor={NOTE_SHADOW.color}
        shadowOpacity={NOTE_SHADOW.opacity}
        shadowBlur={NOTE_SHADOW.blur}
        shadowOffsetY={NOTE_SHADOW.offsetY}
        shadowForStrokeEnabled={false}
        {...fast}
      />
      {!editing && <Text key={textKey} {...noteText(object)} {...fast} />}
    </Group>
  );
}

interface LabelProps {
  object: BoardObjectOf<'rect' | 'ellipse'>;
  textKey: number;
}

function Label({ object, textKey }: LabelProps) {
  if (object.text === '') return null;
  return <Text key={textKey} {...labelText(object)} {...fast} />;
}

interface ShapeProps {
  object: BoardObjectOf<'rect' | 'ellipse'>;
  detail: boolean;
  /** The label is open in the editor overlay, which draws it instead. */
  editing: boolean;
  textKey: number;
}

function Shape({ object, detail, editing, textKey }: ShapeProps) {
  const outline = {
    stroke: shapeColors(object).outline,
    strokeWidth: SHAPE_STROKE,
    dash: object.dashed ? SHAPE_DASH_PATTERN : SOLID,
    fill: coreColors.surface,
    ...fast,
  };
  if (!detail) {
    // Zoomed out the label isn't drawn, so the outline alone needs no group.
    const placed = { x: object.x, y: object.y, rotation: object.rotation, ...outline };
    return object.type === 'rect' ? (
      <Rect width={object.w} height={object.h} cornerRadius={SHAPE_RADIUS} {...placed} />
    ) : (
      <Ellipse
        radiusX={object.w / 2}
        radiusY={object.h / 2}
        offsetX={-object.w / 2}
        offsetY={-object.h / 2}
        {...placed}
      />
    );
  }
  return (
    <Group x={object.x} y={object.y} rotation={object.rotation} {...fast}>
      {object.type === 'rect' ? (
        <Rect width={object.w} height={object.h} cornerRadius={SHAPE_RADIUS} {...outline} />
      ) : (
        <Ellipse
          x={object.w / 2}
          y={object.h / 2}
          radiusX={object.w / 2}
          radiusY={object.h / 2}
          {...outline}
        />
      )}
      {!editing && <Label object={object} textKey={textKey} />}
    </Group>
  );
}

function Segment({ object }: { object: BoardObjectOf<'line' | 'arrow'> }) {
  const stroke = {
    stroke: inkHex[object.color],
    strokeWidth: SHAPE_STROKE,
    lineCap: 'round',
    lineJoin: 'round',
    ...fast,
  } as const;
  const placed = { x: object.x, y: object.y, rotation: object.rotation };
  const dash = object.dashed ? SEGMENT_DASH_PATTERN : SOLID;
  if (object.type === 'line')
    return <Line {...placed} points={object.points} dash={dash} {...stroke} />;
  // Open chevrons, solid even on a dashed arrow, as in 02-board-active.png.
  const heads = [
    object.startArrowhead ? arrowheadPoints(object.points, 'start') : null,
    object.endArrowhead ? arrowheadPoints(object.points, 'end') : null,
  ];
  return (
    <Group {...placed} {...fast}>
      <Line points={object.points} dash={dash} {...stroke} />
      {heads.map((head, i) => head && <Line key={i} points={head} dash={SOLID} {...stroke} />)}
    </Group>
  );
}

export interface ObjectShapeProps {
  object: BoardObject;
  /**
   * False when zoomed out so far that text is unreadable. Objects then draw flat: one
   * node each, with no text, shadows or sub-pixel note corners, and strokes as plain
   * lines through thinned points (`coarsePoints`), which keeps panning smooth with many
   * objects on screen.
   */
  detail: boolean;
  /** The object's text is being edited in place, so the canvas leaves it out. */
  editing?: boolean;
  /**
   * Keys the Konva text nodes. Konva measures and wraps text with the font loaded
   * when a node is created, so this changes when the note font loads (`useFontsVersion`)
   * and only the text nodes are rebuilt.
   */
  textKey?: number;
}

function ObjectShapeImpl({ object, detail, editing = false, textKey = 0 }: ObjectShapeProps) {
  switch (object.type) {
    case 'sticky':
      return <Sticky object={object} detail={detail} editing={editing} textKey={textKey} />;
    case 'text':
      if (!detail || editing) return null;
      return (
        <Text
          key={textKey}
          {...textObjectText(object)}
          x={object.x}
          y={object.y}
          rotation={object.rotation}
          {...fast}
        />
      );
    case 'rect':
    case 'ellipse':
      return <Shape object={object} detail={detail} editing={editing} textKey={textKey} />;
    case 'line':
    case 'arrow':
      return <Segment object={object} />;
    case 'stroke':
      if (detail) {
        return (
          <StrokeShape
            points={object.points}
            pressure={object.pressure}
            color={object.color}
            width={object.width}
            x={object.x}
            y={object.y}
            rotation={object.rotation}
          />
        );
      }
      // Zoomed out, an even-width line through thinned points looks the same and is cheaper.
      return (
        <Line
          x={object.x}
          y={object.y}
          rotation={object.rotation}
          points={coarsePoints(object.points) as number[]}
          stroke={inkHex[object.color]}
          strokeWidth={object.width}
          lineCap="round"
          lineJoin="round"
          {...fast}
        />
      );
  }
}

/**
 * Draws one board object. Memoized on the object, which the object store keeps
 * stable while it is unchanged. Interaction is DOM-driven (`useToolPointer`).
 */
export const ObjectShape = memo(ObjectShapeImpl);
