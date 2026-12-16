import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { panBy, type Camera, type Point } from './camera';
import { isTypingTarget, startsPan } from './gestures';
import { ZoomInputs, type CameraTransform } from './zoomInputs';

/** Safari's pinch events (not in the DOM typings). `ZoomInputs` arbitrates them. */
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
 * middle button, with space held, or with the hand tool. `ZoomInputs` makes sure a
 * pinch that Safari reports through several event types zooms only once.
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
    const inputs = new ZoomInputs();
    let drag: { pointerId: number; last: Point } | null = null;

    function apply(transform: CameraTransform | null) {
      if (transform) setCamera(transform);
    }

    function onWheel(event: WheelEvent) {
      event.preventDefault();
      apply(inputs.wheel(event, localPoint(el, event)));
    }

    function onGestureStart(event: Event) {
      event.preventDefault();
      inputs.gestureStart(latest.current.camera.zoom, localPoint(el, event as GestureEvent));
    }
    function onGestureChange(event: Event) {
      event.preventDefault();
      apply(inputs.gestureChange((event as GestureEvent).scale));
    }
    function onGestureEnd(event: Event) {
      event.preventDefault();
      inputs.gestureEnd();
    }

    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Element && event.target.closest('button')) return;
      if (event.pointerType === 'touch') {
        inputs.touchDown(event.pointerId, localPoint(el, event));
        if (inputs.touchCount === 2) {
          drag = null;
          setPanning(false);
        }
      }
      if (inputs.touchCount >= 2 || drag) return;
      const { spaceHeld: space, handTool: hand } = latest.current;
      if (!startsPan({ button: event.button, spaceHeld: space, handTool: hand })) return;
      event.preventDefault();
      el.setPointerCapture(event.pointerId);
      drag = { pointerId: event.pointerId, last: localPoint(el, event) };
      setPanning(true);
    }

    function onPointerMove(event: PointerEvent) {
      const point = localPoint(el, event);
      if (event.pointerType === 'touch' && inputs.touchCount === 2) {
        apply(inputs.touchMove(event.pointerId, point));
        return;
      }
      if (event.pointerType === 'touch') inputs.touchMove(event.pointerId, point);
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = point.x - drag.last.x;
      const dy = point.y - drag.last.y;
      drag.last = point;
      setCamera((current) => panBy(current, dx, dy));
    }

    function onPointerEnd(event: PointerEvent) {
      inputs.touchUp(event.pointerId);
      if (drag?.pointerId !== event.pointerId) return;
      drag = null;
      setPanning(false);
    }

    /** Stops middle-click autoscroll from starting. */
    function onAuxDown(event: MouseEvent) {
      if (event.button === 1) event.preventDefault();
    }

    const listeners: [string, (event: never) => void, AddEventListenerOptions?][] = [
      ['wheel', onWheel, { passive: false }],
      ['gesturestart', onGestureStart],
      ['gesturechange', onGestureChange],
      ['gestureend', onGestureEnd],
      ['pointerdown', onPointerDown],
      ['pointermove', onPointerMove],
      ['pointerup', onPointerEnd],
      ['pointercancel', onPointerEnd],
      ['mousedown', onAuxDown],
    ];
    for (const [type, listener, options] of listeners) {
      el.addEventListener(type, listener as EventListener, options);
    }
    return () => {
      for (const [type, listener] of listeners) {
        el.removeEventListener(type, listener as EventListener);
      }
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
