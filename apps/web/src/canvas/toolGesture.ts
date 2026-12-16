import type { Tool, ToolContext, ToolPointerEvent } from '@/tools/tools';

/** Runs a tool handler; the caller decides what to do with errors it throws. */
export type RunHandler = (handle: () => void) => void;

/** Brackets each gesture, so everything it changes is one undo step (ADR-005). */
export interface GestureSteps {
  begin(): void;
  end(): void;
}

const NO_STEPS: GestureSteps = { begin: () => undefined, end: () => undefined };

/**
 * The tool gesture state machine behind `useToolPointer`: one pointer at a time, from
 * pointerdown on the canvas to its release. Every gesture ends in exactly one of the
 * tool's `onPointerUp` (released on the canvas) or `onPointerCancel` (anything else).
 */
export class ToolGesture {
  private active: { pointerId: number; tool: Tool; last: ToolPointerEvent } | null = null;

  constructor(
    private readonly run: RunHandler = (handle) => handle(),
    private readonly steps: GestureSteps = NO_STEPS,
  ) {}

  /** Runs a handler that ends the gesture, then closes its step whatever happens. */
  private finish(handle: () => void): void {
    try {
      this.run(handle);
    } finally {
      this.steps.end();
    }
  }

  isActive(pointerId: number): boolean {
    return this.active?.pointerId === pointerId;
  }

  /**
   * A pointer went down on the canvas. `tool` is null when the press isn't the tool's
   * (panning, another button, a control). Returns whether a gesture started.
   */
  down(event: ToolPointerEvent, tool: Tool | null, touch: boolean, context: ToolContext): boolean {
    if (this.active) {
      // A second finger turns the gesture into a pinch.
      if (touch) this.cancel(this.active.pointerId, event, context);
      return false;
    }
    if (!tool) return false;
    this.active = { pointerId: event.pointerId, tool, last: event };
    this.steps.begin();
    this.run(() => tool.onPointerDown?.(event, context));
    return true;
  }

  move(event: ToolPointerEvent, context: ToolContext): void {
    const active = this.active;
    if (active?.pointerId !== event.pointerId) return;
    active.last = event;
    this.run(() => active.tool.onPointerMove?.(event, context));
  }

  /** The pointer was released; `onCanvas` is whether it was over the bare canvas. */
  up(event: ToolPointerEvent, onCanvas: boolean, context: ToolContext): void {
    const active = this.active;
    if (active?.pointerId !== event.pointerId) return;
    this.active = null;
    this.finish(() =>
      onCanvas
        ? active.tool.onPointerUp?.(event, context)
        : active.tool.onPointerCancel?.(event, context, true),
    );
  }

  /** pointercancel or lostpointercapture: the gesture ends without a release. */
  cancel(pointerId: number, event: ToolPointerEvent, context: ToolContext): void {
    const active = this.active;
    if (active?.pointerId !== pointerId) return;
    this.active = null;
    this.finish(() => active.tool.onPointerCancel?.({ ...event, pointerId }, context, false));
  }

  /** The canvas is going away: cancel any open gesture where its pointer last was. */
  abort(context: ToolContext): void {
    if (this.active) this.cancel(this.active.pointerId, this.active.last, context);
  }
}
