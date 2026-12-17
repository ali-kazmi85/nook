import type { Point } from '@/canvas/camera';
import type { RemotePresence } from './participants';

/** A cursor to draw: someone else's pointer on the canvas. */
export interface RemoteCursor {
  clientId: number;
  name: string;
  color: string;
  /** World coordinates. */
  at: Point;
}

/**
 * Others' pointers that are on the canvas (RT-03). This participant's other tabs are
 * left out: those are the viewer's own pointer.
 */
export function remoteCursors(
  remotes: readonly RemotePresence[],
  selfId: string | null,
): RemoteCursor[] {
  const result: RemoteCursor[] = [];
  for (const { clientId, participantId, name, color, cursor } of remotes) {
    if (cursor && participantId !== selfId) result.push({ clientId, name, color, at: cursor });
  }
  return result;
}

/**
 * Time constant of cursor smoothing, in ms. Positions arrive at 15 Hz (every ~67 ms);
 * easing toward each with this constant covers most of the gap before the next one.
 */
export const CURSOR_EASING_MS = 40;

/** Below this distance (world units) a cursor is where it is going. */
const SETTLED = 0.05;

/**
 * Where a cursor shown at `from` should be `elapsed` ms later as it eases toward `to`:
 * an exponential approach, so it moves smoothly between updates however the frames fall.
 */
export function easeToward(from: Point, to: Point, elapsed: number): Point {
  const t = 1 - Math.exp(-Math.max(0, elapsed) / CURSOR_EASING_MS);
  const x = from.x + (to.x - from.x) * t;
  const y = from.y + (to.y - from.y) * t;
  return Math.hypot(to.x - x, to.y - y) < SETTLED ? to : { x, y };
}
