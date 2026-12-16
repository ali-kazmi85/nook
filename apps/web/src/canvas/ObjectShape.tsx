import { coreColors, noteColors, type BoardObject, type BoardObjectOf } from '@nook/shared';
import { memo } from 'react';
import { Arrow, Ellipse, Group, Line, Rect, Text } from 'react-konva';
import { coarsePoints } from './lod';
import { fast, inkHex, StrokeShape } from './StrokeShape';

const UI_FONT = 'Inter Variable, system-ui, sans-serif';
/** The font notes are drawn in, as a CSS font shorthand for `document.fonts`. */
export const NOTE_FONT = "400 16px 'Inter Variable'";
const NOTE_PADDING = 20;
const SHAPE_STROKE = 2;
const DASH = [8, 6];
const SOLID: number[] = [];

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
        cornerRadius={2}
        shadowColor={coreColors.ink}
        shadowOpacity={0.1}
        shadowBlur={12}
        shadowOffsetY={4}
        shadowForStrokeEnabled={false}
        {...fast}
      />
      {!editing && (
        <Text
          key={textKey}
          x={NOTE_PADDING}
          y={NOTE_PADDING}
          width={Math.max(object.w - NOTE_PADDING * 2, 1)}
          height={Math.max(object.h - NOTE_PADDING * 2, 1)}
          text={object.text}
          fontFamily={UI_FONT}
          fontSize={object.fontSize}
          lineHeight={1.4}
          fill={coreColors.ink}
          ellipsis
          {...fast}
        />
      )}
    </Group>
  );
}

interface LabelProps {
  object: BoardObjectOf<'rect' | 'ellipse'>;
  textKey: number;
}

function Label({ object, textKey }: LabelProps) {
  if (object.text === '') return null;
  return (
    <Text
      key={textKey}
      width={object.w}
      height={object.h}
      text={object.text}
      align="center"
      verticalAlign="middle"
      fontFamily={UI_FONT}
      fontSize={18}
      fontStyle="500"
      fill={coreColors.ink}
      padding={12}
      {...fast}
    />
  );
}

interface ShapeProps {
  object: BoardObjectOf<'rect' | 'ellipse'>;
  detail: boolean;
  textKey: number;
}

function Shape({ object, detail, textKey }: ShapeProps) {
  const outline = {
    stroke: inkHex[object.color],
    strokeWidth: SHAPE_STROKE,
    dash: object.dashed ? DASH : SOLID,
    fill: coreColors.surface,
    ...fast,
  };
  if (!detail) {
    // Zoomed out the label isn't drawn, so the outline alone needs no group.
    const placed = { x: object.x, y: object.y, rotation: object.rotation, ...outline };
    return object.type === 'rect' ? (
      <Rect width={object.w} height={object.h} cornerRadius={12} {...placed} />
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
        <Rect width={object.w} height={object.h} cornerRadius={12} {...outline} />
      ) : (
        <Ellipse
          x={object.w / 2}
          y={object.h / 2}
          radiusX={object.w / 2}
          radiusY={object.h / 2}
          {...outline}
        />
      )}
      <Label object={object} textKey={textKey} />
    </Group>
  );
}

function Segment({ object }: { object: BoardObjectOf<'line' | 'arrow'> }) {
  const props = {
    x: object.x,
    y: object.y,
    rotation: object.rotation,
    points: object.points,
    stroke: inkHex[object.color],
    strokeWidth: SHAPE_STROKE,
    dash: object.dashed ? DASH : SOLID,
    lineCap: 'round',
    lineJoin: 'round',
    ...fast,
  } as const;
  if (object.type === 'line') return <Line {...props} />;
  return (
    <Arrow
      {...props}
      fill={inkHex[object.color]}
      pointerLength={10}
      pointerWidth={10}
      pointerAtBeginning={object.startArrowhead}
      pointerAtEnding={object.endArrowhead}
    />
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
      if (!detail) return null;
      return (
        <Text
          key={textKey}
          x={object.x}
          y={object.y}
          rotation={object.rotation}
          width={object.w}
          text={object.text}
          fontFamily={UI_FONT}
          fontSize={object.fontSize}
          lineHeight={1.3}
          fill={inkHex[object.color]}
          {...fast}
        />
      );
    case 'rect':
    case 'ellipse':
      return <Shape object={object} detail={detail} textKey={textKey} />;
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
