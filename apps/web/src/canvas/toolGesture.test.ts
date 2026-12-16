import { describe, expect, it } from 'vitest';
import { testToolContext } from '@/test/toolContext';
import type { Tool, ToolPointerEvent } from '@/tools/tools';
import { ToolGesture } from './toolGesture';

const { ctx: context } = testToolContext();

const at = (pointerId = 1): ToolPointerEvent => ({
  pointerId,
  button: 0,
  screen: { x: 10, y: 20 },
  world: { x: 10, y: 20 },
  shiftKey: false,
  zoom: 1,
  pressure: null,
});

function recordingTool(): Tool & { calls: string[] } {
  const calls: string[] = [];
  return {
    id: 'pen',
    label: 'Pen',
    shortcut: 'P',
    cursor: 'crosshair',
    calls,
    onPointerDown: (event) => calls.push(`down:${event.pointerId}`),
    onPointerMove: (event) => calls.push(`move:${event.pointerId}`),
    onPointerUp: (event) => calls.push(`up:${event.pointerId}`),
    onPointerCancel: (event, _context, released) =>
      calls.push(`${released ? 'released' : 'cancel'}:${event.pointerId}`),
  };
}

describe('ToolGesture', () => {
  it('runs down, move and up for a release on the canvas', () => {
    const tool = recordingTool();
    const gesture = new ToolGesture();
    expect(gesture.down(at(), tool, false, context)).toBe(true);
    gesture.move(at(), context);
    gesture.up(at(), true, context);
    expect(tool.calls).toEqual(['down:1', 'move:1', 'up:1']);
    expect(gesture.isActive(1)).toBe(false);
  });

  it('cancels instead of finishing when released off the canvas', () => {
    const tool = recordingTool();
    const gesture = new ToolGesture();
    gesture.down(at(), tool, false, context);
    gesture.up(at(), false, context);
    expect(tool.calls).toEqual(['down:1', 'released:1']);
    expect(gesture.isActive(1)).toBe(false);
  });

  it('pointercancel or lost capture clears the gesture and tells the tool', () => {
    const tool = recordingTool();
    const gesture = new ToolGesture();
    gesture.down(at(), tool, false, context);
    gesture.cancel(1, at(), context);
    expect(tool.calls).toEqual(['down:1', 'cancel:1']);
    // The lostpointercapture that follows a release or a cancel is ignored.
    gesture.cancel(1, at(), context);
    gesture.up(at(), true, context);
    expect(tool.calls).toEqual(['down:1', 'cancel:1']);
    // And the next press starts a new gesture.
    expect(gesture.down(at(2), tool, false, context)).toBe(true);
  });

  it('abort cancels an open gesture once, and does nothing without one', () => {
    const tool = recordingTool();
    const gesture = new ToolGesture();
    gesture.abort(context);
    gesture.down(at(3), tool, false, context);
    gesture.move(at(3), context);
    gesture.abort(context);
    gesture.abort(context);
    expect(tool.calls).toEqual(['down:3', 'move:3', 'cancel:3']);
    expect(gesture.isActive(3)).toBe(false);
  });

  it('ignores other pointers and presses that are not the tool’s', () => {
    const tool = recordingTool();
    const gesture = new ToolGesture();
    expect(gesture.down(at(), null, false, context)).toBe(false);
    gesture.down(at(1), tool, false, context);
    expect(gesture.down(at(2), tool, false, context)).toBe(false);
    gesture.move(at(2), context);
    gesture.up(at(2), true, context);
    gesture.cancel(2, at(2), context);
    expect(tool.calls).toEqual(['down:1']);
  });

  it('a second finger turns the gesture into a pinch and cancels it', () => {
    const tool = recordingTool();
    const gesture = new ToolGesture();
    gesture.down(at(1), tool, true, context);
    expect(gesture.down(at(2), tool, true, context)).toBe(false);
    gesture.up(at(1), true, context);
    expect(tool.calls).toEqual(['down:1', 'cancel:1']);
  });

  it('passes handler errors to the runner', () => {
    const errors: unknown[] = [];
    const gesture = new ToolGesture((handle) => {
      try {
        handle();
      } catch (error) {
        errors.push(error);
      }
    });
    const tool: Tool = {
      ...recordingTool(),
      onPointerUp: () => {
        throw new Error('full');
      },
    };
    gesture.down(at(), tool, false, context);
    gesture.up(at(), true, context);
    expect(errors).toHaveLength(1);
    expect(gesture.isActive(1)).toBe(false);
  });

  it('brackets every gesture in one undo step, however it ends', () => {
    const calls: string[] = [];
    const tool = recordingTool();
    const gesture = new ToolGesture(undefined, {
      begin: () => calls.push('begin'),
      end: () => calls.push('end'),
    });
    gesture.down(at(1), null, false, context);
    expect(calls).toEqual([]);

    gesture.down(at(1), tool, false, context);
    gesture.move(at(1), context);
    gesture.up(at(1), true, context);
    gesture.down(at(2), tool, false, context);
    gesture.up(at(2), false, context);
    gesture.down(at(3), tool, false, context);
    gesture.cancel(3, at(3), context);
    gesture.down(at(4), tool, true, context);
    gesture.down(at(5), tool, true, context);
    gesture.down(at(6), tool, false, context);
    gesture.abort(context);
    expect(calls).toEqual(Array.from({ length: 5 }, () => ['begin', 'end']).flat());
    // The step opens before the tool's first change and closes after its last.
    expect(tool.calls[0]).toBe('down:1');
  });

  it('closes the step even when the final handler throws', () => {
    const calls: string[] = [];
    const gesture = new ToolGesture(undefined, {
      begin: () => calls.push('begin'),
      end: () => calls.push('end'),
    });
    const tool: Tool = {
      ...recordingTool(),
      onPointerUp: () => {
        throw new Error('broken');
      },
    };
    gesture.down(at(), tool, false, context);
    expect(() => gesture.up(at(), true, context)).toThrow('broken');
    expect(calls).toEqual(['begin', 'end']);
  });
});
