import { zoomAt, type Camera, type Point } from './camera';
import { applyPinch, applyWheel, type WheelInput } from './gestures';

/** A camera change to apply with `setCamera(transform)`. Pure, so it is safe to replay. */
export type CameraTransform = (camera: Camera) => Camera;

/**
 * Decides which input owns a pinch, so one physical gesture never zooms twice.
 *
 * - **Touch pinch (iOS/iPadOS Safari)** fires pointer events *and* Safari's
 *   `gesturestart`/`gesturechange`. Touch pointers win: a gesture during which any
 *   touch pointer was down changes nothing, even after the fingers lift, so its
 *   absolute scale never jumps the camera (the caller still prevents its default).
 * - **Trackpad pinch (macOS Safari)** can arrive as gesture events and as ctrl+wheel.
 *   The gesture wins: from `gesturestart` to `gestureend`, ctrl/⌘+wheel is ignored.
 *   Plain wheel (two-finger scroll) still pans.
 * - Other browsers send only one of these, which then works on its own.
 *
 * It holds only input state; every camera change comes back as a pure transform.
 */
export class ZoomInputs {
  private readonly touches = new Map<number, Point>();
  /** `touch`: touch pointers took part, so this gesture never moves the camera. */
  private gesture: { zoom: number; anchor: Point; touch: boolean } | null = null;

  get touchCount(): number {
    return this.touches.size;
  }

  touchDown(pointerId: number, point: Point): void {
    this.touches.set(pointerId, point);
    if (this.gesture) this.gesture.touch = true;
  }

  touchUp(pointerId: number): void {
    this.touches.delete(pointerId);
  }

  /** Two touch pointers pinch-zoom and pan; returns null for anything else. */
  touchMove(pointerId: number, point: Point): CameraTransform | null {
    const previous = this.touches.get(pointerId);
    if (!previous) return null;
    this.touches.set(pointerId, point);
    if (this.touches.size !== 2) return null;
    const other = [...this.touches].find(([id]) => id !== pointerId)?.[1];
    if (!other) return null;
    return (camera) => applyPinch(camera, [previous, other], [point, other]);
  }

  /** `zoom` is the camera's zoom when the gesture starts. */
  gestureStart(zoom: number, anchor: Point): void {
    this.gesture = { zoom, anchor, touch: this.touches.size > 0 };
  }

  gestureChange(scale: number): CameraTransform | null {
    const start = this.gesture;
    if (!start) return null;
    if (this.touches.size > 0) start.touch = true;
    if (start.touch) return null;
    return (camera) => zoomAt(camera, start.anchor, start.zoom * scale);
  }

  gestureEnd(): void {
    this.gesture = null;
  }

  wheel(input: WheelInput, pointer: Point): CameraTransform | null {
    if (this.gesture && (input.ctrlKey || input.metaKey)) return null;
    return (camera) => applyWheel(camera, input, pointer);
  }
}
