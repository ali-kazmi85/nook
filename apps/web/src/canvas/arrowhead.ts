/** How far an arrowhead reaches back from the tip, in world units. */
export const ARROWHEAD_LENGTH = 12;
/** How far each side of an arrowhead spreads from the line. */
export const ARROWHEAD_SPREAD = 8;

/**
 * The open chevron (02-board-active.png) at one end of a polyline of flat points:
 * `[leftX, leftY, tipX, tipY, rightX, rightY]`, pointing along the last segment that
 * has a length. Null when every point is the same, so there is no direction.
 */
export function arrowheadPoints(points: readonly number[], at: 'start' | 'end'): number[] | null {
  const count = Math.floor(points.length / 2);
  const order = Array.from({ length: count }, (_, i) => (at === 'end' ? count - 1 - i : i));
  const [tipIndex = 0, ...rest] = order;
  const tipX = points[tipIndex * 2] ?? 0;
  const tipY = points[tipIndex * 2 + 1] ?? 0;
  for (const i of rest) {
    const dx = tipX - (points[i * 2] ?? 0);
    const dy = tipY - (points[i * 2 + 1] ?? 0);
    const length = Math.hypot(dx, dy);
    if (length === 0) continue;
    const ux = dx / length;
    const uy = dy / length;
    const baseX = tipX - ux * ARROWHEAD_LENGTH;
    const baseY = tipY - uy * ARROWHEAD_LENGTH;
    const nx = -uy * ARROWHEAD_SPREAD;
    const ny = ux * ARROWHEAD_SPREAD;
    return [baseX + nx, baseY + ny, tipX, tipY, baseX - nx, baseY - ny];
  }
  return null;
}
