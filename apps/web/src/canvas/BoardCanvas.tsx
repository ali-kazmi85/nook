import { useCallback, useEffect, useMemo, useState } from 'react';
import { Layer, Stage } from 'react-konva';
import type * as Y from 'yjs';
import { cachedObjectBounds, contentBounds, intersects } from './bounds';
import {
  fitBounds,
  INITIAL_CAMERA,
  steppedZoom,
  viewportCenter,
  visibleWorldBounds,
  zoomAt,
  type Camera,
  type Size,
} from './camera';
import { DEFAULT_TOOL, toolById, type ToolId } from '@/tools/tools';
import { DotGrid } from './DotGrid';
import { isTypingTarget, zoomShortcut } from './gestures';
import { ObjectShape } from './ObjectShape';
import { exposeCameraForTests } from './testHooks';
import { usePanZoom } from './usePanZoom';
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
  /** Show the zoom controls and take zoom shortcuts (the board is open and joined). */
  interactive: boolean;
  /** The active tool: sets the canvas cursor; with the hand tool, primary drags pan. */
  tool?: ToolId;
}

/**
 * The infinite canvas (CAN-01, CAN-08): a react-konva stage filling the board area,
 * rendering the board doc's objects through a local camera that is never synced.
 */
export function BoardCanvas({ doc, interactive, tool = DEFAULT_TOOL }: BoardCanvasProps) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const size = useElementSize(element);
  const [camera, setCamera] = useState<Camera>(INITIAL_CAMERA);
  const objects = useYObjects(doc);
  const { spaceHeld, panning } = usePanZoom(element, camera, setCamera, tool === 'hand');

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

  useEffect(() => {
    if (!interactive) return;
    function onKeyDown(event: KeyboardEvent) {
      if (isTypingTarget(event.target)) return;
      const shortcut = zoomShortcut(event);
      if (!shortcut) return;
      event.preventDefault();
      if (shortcut === 'reset') reset();
      else fit();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [interactive, reset, fit]);

  useEffect(() => exposeCameraForTests(camera), [camera]);

  const visible = useMemo(() => {
    if (!size) return [];
    const view = visibleWorldBounds(camera, size);
    const margin = CULL_MARGIN / camera.zoom;
    const area = {
      minX: view.minX - margin,
      minY: view.minY - margin,
      maxX: view.maxX + margin,
      maxY: view.maxY + margin,
    };
    return objects.filter((object) => intersects(cachedObjectBounds(object), area));
  }, [objects, camera, size]);

  const detail = camera.zoom >= DETAIL_ZOOM;
  const cursor = panning ? 'grabbing' : spaceHeld ? 'grab' : toolById(tool).cursor;

  return (
    <div ref={setElement} className={styles.canvas} style={{ cursor }}>
      {size && (
        <Stage width={size.width} height={size.height}>
          <DotGrid camera={camera} size={size} />
          <Layer
            x={camera.x}
            y={camera.y}
            scaleX={camera.zoom}
            scaleY={camera.zoom}
            listening={false}
          >
            {visible.map((object) => (
              <ObjectShape key={object.id} object={object} detail={detail} />
            ))}
          </Layer>
        </Stage>
      )}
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
