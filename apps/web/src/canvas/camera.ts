/**
 * Viewport math for the infinite canvas (CAN-01, CAN-08). The camera is local UI
 * state, never part of the board doc: `screen = world * zoom + (x, y)`, where screen
 * coordinates are CSS pixels relative to the canvas element.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
export const INITIAL_CAMERA: Camera = { x: 0, y: 0, zoom: 1 };

/** Stops for the zoom buttons. Wheel and pinch zoom are continuous. */
export const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

/** Largest wheel delta that counts towards zoom in one event. */
const WHEEL_ZOOM_CAP = 25;

/** Screen space kept free around the content by fit-to-content, in CSS pixels. */
export const FIT_PADDING = 80;

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function screenToWorld(camera: Camera, point: Point): Point {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom };
}

export function worldToScreen(camera: Camera, point: Point): Point {
  return { x: point.x * camera.zoom + camera.x, y: point.y * camera.zoom + camera.y };
}

export function panBy(camera: Camera, dx: number, dy: number): Camera {
  return { ...camera, x: camera.x + dx, y: camera.y + dy };
}

/** Changes the zoom (clamped) while the world point under `anchor` stays put on screen. */
export function zoomAt(camera: Camera, anchor: Point, zoom: number): Camera {
  const next = clampZoom(zoom);
  const world = screenToWorld(camera, anchor);
  return { x: anchor.x - world.x * next, y: anchor.y - world.y * next, zoom: next };
}

/**
 * Zoom factor for one wheel event (ctrl/⌘+wheel or a trackpad pinch). Pinches send
 * small deltas, so they zoom smoothly; a mouse-wheel notch (about 100 px, or 3 lines)
 * is capped so it zooms by at most about ×1.28 per event.
 */
export function wheelZoomFactor(deltaY: number): number {
  const capped = Math.max(-WHEEL_ZOOM_CAP, Math.min(WHEEL_ZOOM_CAP, deltaY));
  return Math.exp(-capped * 0.01);
}

/** The next zoom stop above (`1`) or below (`-1`) the current zoom. */
export function steppedZoom(zoom: number, direction: 1 | -1): number {
  const epsilon = 1e-6;
  const stop =
    direction === 1
      ? ZOOM_STEPS.find((step) => step > zoom + epsilon)
      : ZOOM_STEPS.findLast((step) => step < zoom - epsilon);
  return stop ?? (direction === 1 ? MAX_ZOOM : MIN_ZOOM);
}

export function viewportCenter(viewport: Size): Point {
  return { x: viewport.width / 2, y: viewport.height / 2 };
}

/** The part of the world the viewport shows. */
export function visibleWorldBounds(camera: Camera, viewport: Size): Bounds {
  const topLeft = screenToWorld(camera, { x: 0, y: 0 });
  const bottomRight = screenToWorld(camera, { x: viewport.width, y: viewport.height });
  return { minX: topLeft.x, minY: topLeft.y, maxX: bottomRight.x, maxY: bottomRight.y };
}

/**
 * The camera that centers `bounds` in the viewport with `padding` around it. Never
 * zooms in past 100%, so a single small object isn't blown up to fill the screen.
 */
export function fitBounds(bounds: Bounds, viewport: Size, padding = FIT_PADDING): Camera {
  const width = Math.max(bounds.maxX - bounds.minX, 1);
  const height = Math.max(bounds.maxY - bounds.minY, 1);
  const availableWidth = Math.max(viewport.width - padding * 2, 1);
  const availableHeight = Math.max(viewport.height - padding * 2, 1);
  const zoom = clampZoom(Math.min(availableWidth / width, availableHeight / height, 1));
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerY = (bounds.minY + bounds.maxY) / 2;
  return {
    x: viewport.width / 2 - centerX * zoom,
    y: viewport.height / 2 - centerY * zoom,
    zoom,
  };
}

/** The zoom as the label shows it, e.g. "125%". */
export function zoomLabel(zoom: number): string {
  return `${Math.round(zoom * 100)}%`;
}

/**
 * CSS transform (with `transform-origin: 0 0`) that lays a DOM overlay over an object
 * drawn at `x`/`y` with `rotation` degrees, matching Konva's transform for the node.
 */
export function overlayTransform(
  camera: Camera,
  object: { x: number; y: number; rotation: number },
): string {
  const { x, y } = worldToScreen(camera, object);
  return `translate(${x}px, ${y}px) rotate(${object.rotation}deg) scale(${camera.zoom})`;
}
