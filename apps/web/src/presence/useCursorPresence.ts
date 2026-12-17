import { useEffect, useRef } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import { screenToWorld, type Camera, type Point } from '@/canvas/camera';
import { localPoint } from '@/canvas/gestures';
import { roundHundredths as round } from '@/canvas/precision';
import { presenceBatchFor } from './presenceBatch';

/** The world point under a screen point, at the precision presence is sent with. */
function cursorAt(camera: Camera, screen: Point): Point {
  const world = screenToWorld(camera, screen);
  return { x: round(world.x), y: round(world.y) };
}

/**
 * Shares where this participant's pointer is on the canvas `element` (RT-03), in world
 * coordinates, at most 15 Hz. Leaving the canvas, or the canvas going away, hides it.
 * When the view pans or zooms under a still pointer, the point under it is sent again.
 */
export function useCursorPresence(
  element: HTMLElement | null,
  camera: Camera,
  awareness: Awareness,
): void {
  const cameraRef = useRef(camera);
  const pointer = useRef<Point | null>(null);

  useEffect(() => {
    if (!element) return;
    const el = element;
    const batch = presenceBatchFor(awareness);
    function onMove(event: PointerEvent) {
      const screen = localPoint(el, event);
      pointer.current = screen;
      batch.schedule({ cursor: cursorAt(cameraRef.current, screen) });
    }
    // Batched too, so a pointer darting in and out of the canvas stays within the rate.
    function onLeave() {
      pointer.current = null;
      batch.schedule({ cursor: null });
    }
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerleave', onLeave);
    return () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
      onLeave();
    };
  }, [element, awareness]);

  useEffect(() => {
    cameraRef.current = camera;
    if (pointer.current) {
      presenceBatchFor(awareness).schedule({ cursor: cursorAt(camera, pointer.current) });
    }
  }, [camera, awareness]);
}
