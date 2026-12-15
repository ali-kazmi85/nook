import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { panBy, zoomAt, type Camera, type Point } from './camera';
import { applyPinch, applyWheel, isTypingTarget, startsPan } from './gestures';

/** Safari's trackpad pinch events (not in the DOM typings). */
interface GestureEvent extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

export interface PanZoomState {
  /** Space is held, so a primary-button drag pans. */
  spaceHeld: boolean;
  panning: boolean;
}

function localPoint(element: HTMLElement, event: { clientX: number; clientY: number }): Point {
  const rect = element.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

/** Space pans only where it isn't already typing or pressing a focused control. */
function isSpaceForPanning(event: KeyboardEvent): boolean {
  if (event.code !== 'Space' || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (isTypingTarget(event.target)) return false;
  const target = event.target as Partial<HTMLElement> | null;
  return typeof target?.closest !== 'function' || target.closest('button, a') === null;
}

/**
 * Pointer, wheel and key handling for the canvas element: wheel and two-finger scroll
 * pan, ctrl/⌘+wheel and pinch zoom around the pointer, and dragging pans with the
 * middle button, with space held, or with the hand tool.
 */
export function usePanZoom(
  element: HTMLElement | null,
  camera: Camera,
  setCamera: Dispatch<SetStateAction<Camera>>,
  handTool: boolean,
): PanZoomState {
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const latest = useRef({ camera, spaceHeld, handTool });

  useEffect(() => {
    latest.current = { camera, spaceHeld, handTool };
  });

  useEffect(() => {
    if (!element) return;
    const el = element;

    function onWheel(event: WheelEvent) {
      event.preventDefault();
      const pointer = localPoint(el, event);
      setCamera((current) => applyWheel(current, event, pointer));
    }

    let gesture: { zoom: number; anchor: Point } | null = null;
    function onGestureStart(event: Event) {
      event.preventDefault();
      gesture = { zoom: latest.current.camera.zoom, anchor: localPoint(el, event as GestureEvent) };
    }
    function onGestureChange(event: Event) {
      event.preventDefault();
      const { scale } = event as GestureEvent;
      const start = gesture;
      if (start) setCamera((current) => zoomAt(current, start.anchor, start.zoom * scale));
    }

    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('gesturestart', onGestureStart);
    el.addEventListener('gesturechange', onGestureChange);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('gesturestart', onGestureStart);
      el.removeEventListener('gesturechange', onGestureChange);
    };
  }, [element, setCamera]);

  useEffect(() => {
    if (!element) return;
    const el = element;
    const touches = new Map<number, Point>();
    let drag: { pointerId: number; last: Point } | null = null;

    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Element && event.target.closest('button')) return;
      if (event.pointerType === 'touch') {
        touches.set(event.pointerId, localPoint(el, event));
        if (touches.size === 2) {
          drag = null;
          setPanning(false);
        }
      }
      if (touches.size >= 2 || drag) return;
      const { spaceHeld: space, handTool: hand } = latest.current;
      if (!startsPan({ button: event.button, spaceHeld: space, handTool: hand })) return;
      event.preventDefault();
      el.setPointerCapture(event.pointerId);
      drag = { pointerId: event.pointerId, last: localPoint(el, event) };
      setPanning(true);
    }

    function onPointerMove(event: PointerEvent) {
      const point = localPoint(el, event);
      const previous = touches.get(event.pointerId);
      if (previous && touches.size === 2) {
        const [other] = [...touches].filter(([id]) => id !== event.pointerId);
        if (other) {
          const otherPoint = other[1];
          setCamera((current) => applyPinch(current, [previous, otherPoint], [point, otherPoint]));
        }
        touches.set(event.pointerId, point);
        return;
      }
      if (previous) touches.set(event.pointerId, point);
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = point.x - drag.last.x;
      const dy = point.y - drag.last.y;
      drag.last = point;
      setCamera((current) => panBy(current, dx, dy));
    }

    function onPointerEnd(event: PointerEvent) {
      touches.delete(event.pointerId);
      if (drag?.pointerId !== event.pointerId) return;
      drag = null;
      setPanning(false);
    }

    /** Stops middle-click autoscroll from starting. */
    function onAuxDown(event: MouseEvent) {
      if (event.button === 1) event.preventDefault();
    }

    el.addEventListener('pointerdown', onPointerDown);
    el.addEventListener('pointermove', onPointerMove);
    el.addEventListener('pointerup', onPointerEnd);
    el.addEventListener('pointercancel', onPointerEnd);
    el.addEventListener('mousedown', onAuxDown);
    return () => {
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('pointermove', onPointerMove);
      el.removeEventListener('pointerup', onPointerEnd);
      el.removeEventListener('pointercancel', onPointerEnd);
      el.removeEventListener('mousedown', onAuxDown);
    };
  }, [element, setCamera]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!isSpaceForPanning(event)) return;
      event.preventDefault();
      if (!event.repeat) setSpaceHeld(true);
    }
    function onKeyUp(event: KeyboardEvent) {
      if (event.code === 'Space') setSpaceHeld(false);
    }
    function onBlur() {
      setSpaceHeld(false);
    }
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  return { spaceHeld, panning };
}
