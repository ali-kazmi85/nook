import { BoardDocError } from '@nook/shared';
import { useEffect, useRef } from 'react';
import {
  toolById,
  type Tool,
  type ToolContext,
  type ToolId,
  type ToolPointerEvent,
} from '@/tools/tools';
import { screenToWorld, type Camera } from './camera';
import { localPoint } from './gestures';

export interface ToolPointerState {
  camera: Camera;
  tool: ToolId;
  /** Space is held, so primary drags pan instead of reaching the tool. */
  spaceHeld: boolean;
  context: ToolContext;
  /** A tool's change was refused by the doc helpers (e.g. the board is full). */
  onError(error: BoardDocError): void;
}

/** Events from controls and editors over the canvas are theirs, not the tool's. */
function isOverlayTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('button, a, input, textarea') !== null;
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
    let active: { pointerId: number; tool: Tool } | null = null;

    function toolEvent(event: PointerEvent | MouseEvent, pointerId: number): ToolPointerEvent {
      const screen = localPoint(el, event);
      return {
        pointerId,
        button: event.button,
        screen,
        world: screenToWorld(latest.current.camera, screen),
        shiftKey: event.shiftKey,
      };
    }

    function run(handle: () => void) {
      try {
        handle();
      } catch (error) {
        if (!(error instanceof BoardDocError)) throw error;
        latest.current.onError(error);
      }
    }

    function reachesTool(event: MouseEvent): boolean {
      const { spaceHeld, tool } = latest.current;
      return event.button === 0 && !spaceHeld && tool !== 'hand' && !isOverlayTarget(event.target);
    }

    function onPointerDown(event: PointerEvent) {
      if (active) {
        // A second finger turns the gesture into a pinch.
        if (event.pointerType === 'touch') active = null;
        return;
      }
      if (!reachesTool(event)) return;
      const tool = toolById(latest.current.tool);
      active = { pointerId: event.pointerId, tool };
      // The gesture's move and up events reach the canvas even off it (rail, top bar,
      // outside the window); otherwise a release elsewhere would leave it open.
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        // Not an active pointer (a synthetic event): nothing to capture.
      }
      run(() => tool.onPointerDown?.(toolEvent(event, event.pointerId), latest.current.context));
    }

    function onPointerMove(event: PointerEvent) {
      if (active?.pointerId !== event.pointerId) return;
      const { tool } = active;
      run(() => tool.onPointerMove?.(toolEvent(event, event.pointerId), latest.current.context));
    }

    function onPointerUp(event: PointerEvent) {
      if (active?.pointerId !== event.pointerId) return;
      const { tool } = active;
      active = null;
      // Captured, so the target is the canvas: check what is really under the pointer.
      if (!releasedOnCanvas(event)) return;
      run(() => tool.onPointerUp?.(toolEvent(event, event.pointerId), latest.current.context));
    }

    function releasedOnCanvas(event: PointerEvent): boolean {
      const under = document.elementFromPoint(event.clientX, event.clientY);
      return under !== null && el.contains(under) && !isOverlayTarget(under);
    }

    /** pointercancel and lostpointercapture end a gesture without reaching the tool. */
    function onPointerLost(event: PointerEvent) {
      if (active?.pointerId === event.pointerId) active = null;
    }

    function onDoubleClick(event: MouseEvent) {
      if (!reachesTool(event)) return;
      const tool = toolById(latest.current.tool);
      run(() => tool.onDoubleClick?.(toolEvent(event, -1), latest.current.context));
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
    };
  }, [element]);
}
