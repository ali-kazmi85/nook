import { coreColors, type BoardDocError, type BoardObject } from '@nook/shared';
import type Konva from 'konva';
import type { KonvaEventObject } from 'konva/lib/Node';
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { Group, Layer, Rect, Transformer } from 'react-konva';
import type * as Y from 'yjs';
import { historyFor, type UndoHistory } from '@/history/undoHistory';
import type { Bounds, Camera } from './camera';
import { LiveEdit, type PreviewObjects } from './liveEdit';
import { applyNodeTransform, canResize, proxyBox } from './transform';

/** Design system, "Selection": a 1.5px clay outline with square white handles in clay. */
const OUTLINE_WIDTH = 1.5;
const HANDLE_SIZE = 10;
const CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
/** Smallest selection box a resize may leave, in CSS pixels. */
const MIN_BOX = 8;
const MARQUEE_FILL_OPACITY = 0.08;

export interface SelectionLayerProps {
  doc: Y.Doc;
  camera: Camera;
  /** The selected objects as drawn (any gesture preview applied). */
  selected: readonly BoardObject[];
  marquee: Bounds | null;
  preview: PreviewObjects;
  onError(error: BoardDocError): void;
  /** The transformer, so the canvas can tell a press on its handles from one on the board. */
  transformer: RefObject<Konva.Transformer | null>;
}

function keepBoxBigEnough<T extends { width: number; height: number }>(before: T, after: T): T {
  return Math.abs(after.width) < MIN_BOX || Math.abs(after.height) < MIN_BOX ? before : after;
}

/**
 * The local interaction layer (architecture, "Client architecture"): the selection's
 * Konva Transformer and the marquee. The Transformer drives invisible proxy rects, one
 * per selected object (`proxyBox`); each transform step is turned back into object
 * geometry and runs through a `LiveEdit`, so resize and rotate (CAN-04) preview
 * locally at once and reach the doc like a move does.
 */
export function SelectionLayer({
  doc,
  camera,
  selected,
  marquee,
  preview,
  onError,
  transformer,
}: SelectionLayerProps) {
  const proxies = useRef<Konva.Group>(null);
  /** The transform in progress and the undo step holding it together. */
  const edit = useRef<{ live: LiveEdit; history: UndoHistory } | null>(null);
  const latest = useRef({ selected, doc, preview, onError });
  useEffect(() => {
    latest.current = { selected, doc, preview, onError };
  });

  const ids = selected.map((object) => object.id).join(' ');
  useLayoutEffect(() => {
    const nodes = proxies.current?.getChildren() ?? [];
    transformer.current?.nodes([...nodes]);
  }, [ids, transformer]);

  /** Writes where the transform got to and closes its undo step. */
  function endEdit() {
    const current = edit.current;
    edit.current = null;
    if (!current) return;
    try {
      current.live.end();
    } finally {
      current.history.endStep();
    }
  }

  // Unmounting mid-transform still writes where it got to.
  useEffect(() => endEdit, []);

  function onTransformStart() {
    const { selected: objects, doc: target, preview: show, onError: fail } = latest.current;
    endEdit();
    const base = new Map(objects.map((object) => [object.id, object]));
    const history = historyFor(target);
    history.beginStep();
    edit.current = { live: new LiveEdit(target, base, show, fail), history };
  }

  function onTransform(event: KonvaEventObject<Event>) {
    const tr = transformer.current;
    const live = edit.current?.live;
    if (!tr || !live) return;
    const nodes = tr.nodes();
    // The Transformer has placed every node before it fires one event per node, so the
    // first node's event handles the whole selection at once.
    if (event.target !== nodes[0]) return;
    const next = new Map<string, BoardObject>();
    for (const node of nodes) {
      const object = live.current(node.id());
      if (!object) continue;
      const updated = applyNodeTransform(object, {
        x: node.x(),
        y: node.y(),
        rotation: node.rotation(),
        scaleX: node.scaleX(),
        scaleY: node.scaleY(),
      });
      // Back to an unscaled, unskewed proxy, so the next step starts from real geometry.
      node.setAttrs({ ...proxyBox(updated), scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 });
      next.set(updated.id, updated);
    }
    live.update(next);
  }

  const resizable = selected.every(canResize);
  const multiple = selected.length > 1;
  const scale = { x: camera.x, y: camera.y, scaleX: camera.zoom, scaleY: camera.zoom };

  return (
    <Layer>
      <Group ref={proxies} {...scale} listening={false}>
        {selected.map((object) => (
          <Rect
            key={object.id}
            id={object.id}
            {...proxyBox(object)}
            // In a multi-selection the box wraps them all, so each also gets an outline.
            stroke={coreColors.clay}
            strokeEnabled={multiple}
            strokeWidth={1}
            strokeScaleEnabled={false}
            listening={false}
          />
        ))}
      </Group>
      <Transformer
        ref={transformer}
        rotateEnabled
        resizeEnabled={resizable}
        enabledAnchors={CORNERS}
        keepRatio={false}
        flipEnabled={false}
        ignoreStroke
        borderStroke={coreColors.clay}
        borderStrokeWidth={OUTLINE_WIDTH}
        anchorStroke={coreColors.clay}
        anchorStrokeWidth={OUTLINE_WIDTH}
        anchorFill={coreColors.onAccent}
        anchorSize={HANDLE_SIZE}
        anchorCornerRadius={0}
        rotateAnchorOffset={24}
        boundBoxFunc={keepBoxBigEnough}
        onTransformStart={onTransformStart}
        onTransform={onTransform}
        onTransformEnd={endEdit}
      />
      {marquee && (
        <Group {...scale} listening={false}>
          <Rect
            x={marquee.minX}
            y={marquee.minY}
            width={marquee.maxX - marquee.minX}
            height={marquee.maxY - marquee.minY}
            fill={coreColors.clay}
            opacity={MARQUEE_FILL_OPACITY}
            listening={false}
          />
          <Rect
            x={marquee.minX}
            y={marquee.minY}
            width={marquee.maxX - marquee.minX}
            height={marquee.maxY - marquee.minY}
            stroke={coreColors.clay}
            strokeWidth={1}
            strokeScaleEnabled={false}
            listening={false}
          />
        </Group>
      )}
    </Layer>
  );
}
