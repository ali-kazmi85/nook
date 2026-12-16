import { BoardDocError } from '@nook/shared';
import { useEffect, useRef } from 'react';
import { historyFor, type UndoHistory } from '@/history/undoHistory';
import { toolById, type ToolContext, type ToolId, type ToolPointerEvent } from '@/tools/tools';
import { screenToWorld, type Camera, type Point } from './camera';
import { localPoint } from './gestures';
import { ToolGesture } from './toolGesture';

export interface ToolPointerState {
  camera: Camera;
  tool: ToolId;
  /** Space is held, so primary drags pan instead of reaching the tool. */
  spaceHeld: boolean;
  context: ToolContext;
  /** A tool's change was refused by the doc helpers (e.g. the board is full). */
  onError(error: BoardDocError): void;
  /**
   * Whether a Konva control on the canvas (the selection's transform handles) is under
   * this screen point. Such a press is the control's own, so no tool gesture starts.
   */
  claimedByCanvas(screen: Point): boolean;
}

/** Events from controls and editors over the canvas are theirs, not the tool's. */
function isOverlayTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('button, a, input, textarea, [role="toolbar"]') !== null
  );
}

/**
 * Dispatches primary-button pointer events and double-clicks on the canvas element to
 * the active tool's handlers. Panning (hand tool, space, middle button, two fingers)
 * belongs to `usePanZoom` and never reaches a tool.
 */
export function useToolPointer(element: HTMLElement | null, state: ToolPointerState): void {
  const latest = useRef(state);
  useEffect(() => {
    latest.current = state;
  });

  useEffect(() => {
    if (!element) return;
    const el = element;
    function run(handle: () => void) {
      try {
        handle();
      } catch (error) {
        if (!(error instanceof BoardDocError)) throw error;
        latest.current.onError(error);
      }
    }
    let step: UndoHistory | null = null;
    const gesture = new ToolGesture(run, {
      begin() {
        step = historyFor(latest.current.context.doc);
        step.beginStep();
      },
      end() {
        step?.endStep();
        step = null;
      },
    });

    function toolEvent(event: PointerEvent | MouseEvent, pointerId: number): ToolPointerEvent {
      const screen = localPoint(el, event);
      const { camera } = latest.current;
      // Mice and touch report a made-up pressure (0.5 while pressed); only pens measure it.
      const pen = event instanceof PointerEvent && event.pointerType === 'pen';
      return {
        pointerId,
        button: event.button,
        screen,
        world: screenToWorld(camera, screen),
        shiftKey: event.shiftKey,
        zoom: camera.zoom,
        pressure: pen ? event.pressure : null,
      };
    }

    function reachesTool(event: MouseEvent): boolean {
      const { spaceHeld, tool, claimedByCanvas } = latest.current;
      return (
        event.button === 0 &&
        !spaceHeld &&
        tool !== 'hand' &&
        !isOverlayTarget(event.target) &&
        !claimedByCanvas(localPoint(el, event))
      );
    }

    function onPointerDown(event: PointerEvent) {
      const tool = reachesTool(event) ? toolById(latest.current.tool) : null;
      const started = gesture.down(
        toolEvent(event, event.pointerId),
        tool,
        event.pointerType === 'touch',
        latest.current.context,
      );
      if (!started) return;
      // The gesture's move and up events reach the canvas even off it (rail, top bar,
      // outside the window); otherwise a release elsewhere would leave it open.
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        // Not an active pointer (a synthetic event): nothing to capture.
      }
    }

    function onPointerMove(event: PointerEvent) {
      if (!gesture.isActive(event.pointerId)) return;
      gesture.move(toolEvent(event, event.pointerId), latest.current.context);
    }

    function onPointerUp(event: PointerEvent) {
      if (!gesture.isActive(event.pointerId)) return;
      // Captured, so the target is the canvas: check what is really under the pointer.
      const under = document.elementFromPoint(event.clientX, event.clientY);
      const onCanvas = under !== null && el.contains(under) && !isOverlayTarget(under);
      gesture.up(toolEvent(event, event.pointerId), onCanvas, latest.current.context);
    }

    /** pointercancel and lostpointercapture end a gesture without a release. */
    function onPointerLost(event: PointerEvent) {
      if (!gesture.isActive(event.pointerId)) return;
      gesture.cancel(event.pointerId, toolEvent(event, event.pointerId), latest.current.context);
    }

    function onDoubleClick(event: MouseEvent) {
      if (!reachesTool(event)) return;
      const tool = toolById(latest.current.tool);
      const { context } = latest.current;
      historyFor(context.doc).step(() =>
        run(() => tool.onDoubleClick?.(toolEvent(event, -1), context)),
      );
    }

    const listeners: [string, (event: never) => void][] = [
      ['pointerdown', onPointerDown],
      ['pointermove', onPointerMove],
      ['pointerup', onPointerUp],
      ['pointercancel', onPointerLost],
      ['lostpointercapture', onPointerLost],
      ['dblclick', onDoubleClick],
    ];
    for (const [type, listener] of listeners) el.addEventListener(type, listener as EventListener);
    return () => {
      for (const [type, listener] of listeners) {
        el.removeEventListener(type, listener as EventListener);
      }
      // A drag cut short by unmounting ends here, not at some later press.
      gesture.abort(latest.current.context);
    };
  }, [element]);
}
