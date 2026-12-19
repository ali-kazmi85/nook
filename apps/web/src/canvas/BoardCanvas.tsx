import type { BoardDocError, BoardObject, NewBoardObject } from '@nook/shared';
import type Konva from 'konva';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Layer, Stage } from 'react-konva';
import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';
import { cachedObjectBounds, contentBounds, intersects } from './bounds';
import {
  fitBounds,
  INITIAL_CAMERA,
  steppedZoom,
  viewportCenter,
  visibleWorldBounds,
  zoomAt,
  type Bounds,
  type Camera,
  type Point,
  type Size,
} from './camera';
import { useToast } from '@/components/toaster';
import { historyFor } from '@/history/undoHistory';
import { boardDocErrorMessage } from '@/messages';
import { RemoteCursors } from '@/presence/RemoteCursors';
import { RemoteEditingTags } from '@/presence/RemoteEditingTags';
import { remoteEdits, remoteOutlines } from '@/presence/remoteSelections';
import { useCursorPresence } from '@/presence/useCursorPresence';
import { useRemoteSelections } from '@/presence/useRemoteSelections';
import { useSelectionPresence } from '@/presence/useSelectionPresence';
import { discardIfEmpty } from '@/tools/text';
import { DEFAULT_TOOL, toolById, type ToolContext, type ToolId } from '@/tools/tools';
import { DotGrid } from './DotGrid';
import { isTypingTarget, zoomShortcut } from './gestures';
import { NOTE_FONT, ObjectShape } from './ObjectShape';
import { OverlayLayer } from './OverlayLayer';
import { createLayerSplitter } from './layerSplit';
import { createListStabilizer } from './stableList';
import { SelectionLayer } from './SelectionLayer';
import { SelectionToolbar } from './SelectionToolbar';
import { isEditable, TextEditor, type StopEditingReason } from './TextEditor';
import { exposeCameraForTests } from './testHooks';
import { useFontsVersion } from './useFontsVersion';
import { usePanZoom } from './usePanZoom';
import { useSelection } from './useSelection';
import { useToolPointer } from './useToolPointer';
import { useDrawings } from './useDrawings';
import { useYObjects } from './useYObjects';
import { ZoomControls } from './ZoomControls';
import styles from './BoardCanvas.module.css';

/** Below this zoom, text would be under ~5px on screen, so it isn't drawn. */
const DETAIL_ZOOM = 0.3;
/** Objects this far outside the viewport (in screen pixels) are still drawn. */
const CULL_MARGIN = 200;

function useElementSize(element: HTMLElement | null): Size | null {
  const [size, setSize] = useState<Size | null>(null);
  useEffect(() => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setSize({ width, height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return size;
}

export interface BoardCanvasProps {
  doc: Y.Doc;
  /** This participant's presence on the board: cursor, selection, strokes in progress. */
  awareness: Awareness;
  /** This participant's id, once joined: their other tabs' cursors aren't drawn. */
  selfId?: string | null;
  /** Show the zoom controls and take zoom shortcuts (the board is open and joined). */
  interactive: boolean;
  /**
   * The board takes changes: tools, selection and the text editor. False while it is
   * read-only (ADR-007), when only panning and zooming work.
   */
  editable?: boolean;
  /** The active tool: sets the canvas cursor and gets the canvas's pointer events. */
  tool?: ToolId;
  onToolChange?(tool: ToolId): void;
  /** The object whose text is open in the in-place editor, if any. */
  editingId?: string | null;
  onEdit?(id: string): void;
  onStopEditing?(reason: StopEditingReason): void;
  /**
   * The doc is still loading (until the first sync): what arrives is the board as found,
   * drawn settled rather than as recent changes (`createLayerSplitter`).
   */
  loading?: boolean;
  /**
   * Shown over the canvas while the board has no objects and nothing is being drawn
   * here, inside the canvas element so its non-button parts still reach the tools.
   */
  empty?: ReactNode;
}

const ignore = () => undefined;

interface ObjectListProps {
  objects: readonly BoardObject[];
  detail: boolean;
  editingId: string | null;
  textKey: number;
}

/**
 * The visible objects. Memoized as a whole: while panning over an unchanged visible
 * set, only the layer's transform changes and React skips every shape.
 */
const ObjectList = memo(function ObjectList({
  objects,
  detail,
  editingId,
  textKey,
}: ObjectListProps) {
  return objects.map((object) => (
    <ObjectShape
      key={object.id}
      object={object}
      detail={detail}
      editing={object.id === editingId}
      textKey={textKey}
    />
  ));
});

/**
 * The infinite canvas (CAN-01, CAN-08): a react-konva stage filling the board area,
 * rendering the board doc's objects through a local camera that is never synced.
 */
export function BoardCanvas({
  doc,
  awareness,
  selfId = null,
  interactive,
  editable = true,
  tool = DEFAULT_TOOL,
  onToolChange = ignore,
  editingId = null,
  onEdit = ignore,
  onStopEditing = ignore,
  loading = false,
  empty = null,
}: BoardCanvasProps) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const size = useElementSize(element);
  const [camera, setCamera] = useState<Camera>(INITIAL_CAMERA);
  const objects = useYObjects(doc);
  const fontsVersion = useFontsVersion(NOTE_FONT);
  const toast = useToast();
  const { spaceHeld, panning } = usePanZoom(element, camera, setCamera, tool === 'hand');
  const showError = useCallback(
    (error: BoardDocError) => toast.show(boardDocErrorMessage(error), { tone: 'error' }),
    [toast],
  );
  const canEdit = interactive && editable;
  const selecting = canEdit && tool === 'select';
  const { selection, select } = useSelection({
    doc,
    objects,
    shortcuts: selecting && editingId === null,
    onError: showError,
  });
  const [marquee, setMarquee] = useState<Bounds | null>(null);
  const [preview, setPreview] = useState<ReadonlyMap<string, BoardObject> | null>(null);
  const transformer = useRef<Konva.Transformer>(null);
  const { draft, showDraft, remote } = useDrawings(awareness);
  const [shapeDraft, showShapeDraft] = useState<NewBoardObject | null>(null);
  const context = useMemo<ToolContext>(
    () => ({
      doc,
      objects,
      edit: onEdit,
      setTool: onToolChange,
      selection,
      select,
      showMarquee: setMarquee,
      preview: setPreview,
      fail: showError,
      showDraft,
      showShapeDraft,
    }),
    [doc, objects, onEdit, onToolChange, selection, select, showError, showDraft],
  );
  const claimedByCanvas = useCallback((screen: Point) => {
    const handles = transformer.current;
    const shape = handles?.getStage()?.getIntersection(screen);
    return shape != null && shape.getParent() === handles;
  }, []);
  useCursorPresence(interactive ? element : null, camera, awareness);
  useSelectionPresence(awareness, selection, editingId);
  const remoteSelections = useRemoteSelections(awareness, selfId);
  useToolPointer(canEdit ? element : null, {
    camera,
    tool,
    spaceHeld,
    context,
    onError: showError,
    claimedByCanvas,
  });

  // Other tools and the note editor work without a selection.
  useEffect(() => {
    if (!selecting || editingId !== null) select([]);
  }, [selecting, editingId, select]);

  // Undo and redo put back the selection a step had, when the selection is in use.
  const selectionState = useRef({ selection, restorable: false });
  useLayoutEffect(() => {
    selectionState.current = { selection, restorable: selecting && editingId === null };
  });
  useEffect(
    () =>
      historyFor(doc).bindSelection({
        get: () => selectionState.current.selection,
        restore: (ids) => {
          if (selectionState.current.restorable) select(ids);
        },
      }),
    [doc, select],
  );

  /** The objects as drawn: the doc's, with a gesture in progress shown on top. */
  const drawn = useMemo(
    () => (preview ? objects.map((object) => preview.get(object.id) ?? object) : objects),
    [objects, preview],
  );
  const selected = useMemo(() => {
    const ids = new Set(selection);
    return drawn.filter((object) => ids.has(object.id));
  }, [drawn, selection]);

  const editing = useMemo(() => {
    const object = editingId ? objects.find((candidate) => candidate.id === editingId) : null;
    return object && isEditable(object) ? object : null;
  }, [objects, editingId]);
  const stopEditing = useCallback(
    (reason: StopEditingReason) => {
      // A text box left empty goes away (T16).
      if (editingId) discardIfEmpty(doc, editingId);
      onStopEditing(reason);
    },
    [doc, editingId, onStopEditing],
  );
  // However editing ends, a text box drafted for it stops being a draft.
  useEffect(() => {
    if (editingId === null) return;
    return () => historyFor(doc).endDraft(editingId);
  }, [doc, editingId]);
  // The object went away (deleted elsewhere) while it was open: close the editor.
  useEffect(() => {
    if (editingId && !editing) onStopEditing('blur');
  }, [editingId, editing, onStopEditing]);

  const zoomTo = useCallback(
    (zoom: (current: number) => number) => {
      if (!size) return;
      setCamera((current) => zoomAt(current, viewportCenter(size), zoom(current.zoom)));
    },
    [size],
  );
  const reset = useCallback(() => zoomTo(() => 1), [zoomTo]);
  const content = useMemo(() => contentBounds(objects), [objects]);
  const fit = useCallback(() => {
    if (size && content) setCamera(fitBounds(content, size));
  }, [size, content]);

  // Layout effects, so the shortcuts work, on the latest size and content, from the
  // render that enables them or changes either (issue 261).
  const zoomActions = useRef({ reset, fit });
  useLayoutEffect(() => {
    zoomActions.current = { reset, fit };
  });
  useLayoutEffect(() => {
    if (!interactive) return;
    function onKeyDown(event: KeyboardEvent) {
      if (isTypingTarget(event.target)) return;
      const shortcut = zoomShortcut(event);
      if (!shortcut) return;
      event.preventDefault();
      if (shortcut === 'reset') zoomActions.current.reset();
      else zoomActions.current.fit();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [interactive]);

  useEffect(() => exposeCameraForTests(camera), [camera]);

  /** The world area drawn: the viewport and a margin. New whenever the camera or size is. */
  const area = useMemo(() => {
    if (!size) return null;
    const view = visibleWorldBounds(camera, size);
    const margin = CULL_MARGIN / camera.zoom;
    return {
      minX: view.minX - margin,
      minY: view.minY - margin,
      maxX: view.maxX + margin,
      maxY: view.maxY + margin,
    };
  }, [camera, size]);
  const [stableVisible] = useState(() => createListStabilizer<BoardObject>());
  const visible = useMemo(
    () =>
      stableVisible(
        area ? drawn.filter((object) => intersects(cachedObjectBounds(object), area)) : [],
      ),
    [drawn, area, stableVisible],
  );
  const [splitLayers] = useState(() => createLayerSplitter());
  // A new doc (a reset hands one over) or the end of loading is a new view: all settles.
  const view = useMemo(() => ({ area, doc, loading }), [area, doc, loading]);
  const layers = useMemo(
    () => splitLayers({ drawn, visible, view, loading }),
    [splitLayers, drawn, visible, view, loading],
  );

  const outlines = useMemo(
    () => remoteOutlines(visible, remoteSelections),
    [visible, remoteSelections],
  );
  const edits = useMemo(() => remoteEdits(visible, remoteSelections), [visible, remoteSelections]);

  const detail = camera.zoom >= DETAIL_ZOOM;
  const cursor = panning ? 'grabbing' : spaceHeld ? 'grab' : toolById(tool).cursor;

  return (
    <div ref={setElement} className={styles.canvas} style={{ cursor }}>
      {size && (
        <Stage width={size.width} height={size.height}>
          <DotGrid camera={camera} size={size} />
          {/* Recently changed objects get a canvas of their own, so a change to one
              doesn't redraw every other object (issue 177, `createLayerSplitter`). */}
          {(['settled', 'live'] as const).map((band) => (
            <Layer
              key={band}
              name={`objects ${band}`}
              x={camera.x}
              y={camera.y}
              scaleX={camera.zoom}
              scaleY={camera.zoom}
              listening={false}
            >
              <ObjectList
                objects={layers[band]}
                detail={detail}
                editingId={editing?.id ?? null}
                textKey={fontsVersion}
              />
            </Layer>
          ))}
          <OverlayLayer
            camera={camera}
            draft={draft}
            remote={remote}
            shape={shapeDraft}
            outlines={outlines}
          />
          {canEdit && (
            <SelectionLayer
              doc={doc}
              camera={camera}
              selected={selected}
              marquee={marquee}
              preview={setPreview}
              onError={showError}
              transformer={transformer}
            />
          )}
        </Stage>
      )}
      {/* Under this participant's own toolbar and editor. */}
      <RemoteEditingTags camera={camera} edits={edits} />
      {canEdit && size && selected.length > 0 && !marquee && !preview && (
        <SelectionToolbar
          doc={doc}
          camera={camera}
          canvas={size}
          selected={selected}
          select={select}
          onError={showError}
        />
      )}
      {canEdit && editing && (
        <TextEditor
          doc={doc}
          object={editing}
          camera={camera}
          onStop={stopEditing}
          onError={showError}
        />
      )}
      {objects.length === 0 && !draft && !shapeDraft && empty}
      <RemoteCursors awareness={awareness} camera={camera} selfId={selfId} />
      {interactive && (
        <ZoomControls
          zoom={camera.zoom}
          onZoomIn={() => zoomTo((zoom) => steppedZoom(zoom, 1))}
          onZoomOut={() => zoomTo((zoom) => steppedZoom(zoom, -1))}
          onReset={reset}
          onFit={content ? fit : undefined}
        />
      )}
    </div>
  );
}
