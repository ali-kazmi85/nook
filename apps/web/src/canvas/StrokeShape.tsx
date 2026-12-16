import { coreColors, participantColors, type Drawing, type InkColor } from '@nook/shared';
import { Line } from 'react-konva';
import { cachedStrokeOutline, strokeOutline } from './strokeOutline';

/** Ink colors from the design tokens (sage and blue are the participant greens and blues). */
export const inkHex: Record<InkColor, string> = {
  ink: coreColors.ink,
  clay: coreColors.clay,
  sage: participantColors[1],
  blue: participantColors[2],
};

/** No hit graph or extra stroke pass: interaction is DOM-driven (`useToolPointer`). */
export const fast = { listening: false, perfectDrawEnabled: false } as const;

interface StrokeShapeProps {
  /** Flat points relative to `x`/`y`. */
  points: readonly number[];
  pressure: readonly number[] | undefined;
  color: InkColor;
  width: number;
  x?: number;
  y?: number;
  rotation?: number;
  /** False while the stroke is still being drawn: its outline isn't cached. */
  complete?: boolean;
}

/** A freehand stroke as the filled outline perfect-freehand draws around its points. */
export function StrokeShape({
  points,
  pressure,
  color,
  width,
  x = 0,
  y = 0,
  rotation = 0,
  complete = true,
}: StrokeShapeProps) {
  const outline = complete
    ? cachedStrokeOutline(points, pressure, width)
    : strokeOutline(points, pressure, width, false);
  return (
    <Line x={x} y={y} rotation={rotation} points={outline} closed fill={inkHex[color]} {...fast} />
  );
}

/** A stroke still being drawn, in world coordinates (the local draft or someone else's). */
export function DrawingShape({ drawing }: { drawing: Drawing }) {
  return (
    <StrokeShape
      points={drawing.points}
      pressure={drawing.pressure}
      color={drawing.color}
      width={drawing.width}
      complete={false}
    />
  );
}
