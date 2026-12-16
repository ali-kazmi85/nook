import { createObject, getObject, type BoardObject } from '@nook/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { LIVE_EDIT_INTERVAL, LiveEdit } from './liveEdit';
import { applyNodeTransform } from './transform';

describe('LiveEdit', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const doc = new Y.Doc();
    const id = createObject(doc, {
      type: 'rect',
      x: 10,
      y: 20,
      w: 100,
      h: 50,
      rotation: 0,
      text: '',
      color: 'ink',
      dashed: false,
    });
    const base = getObject(doc, id) as BoardObject;
    const errors: unknown[] = [];
    const edit = new LiveEdit(
      doc,
      new Map([[id, base]]),
      () => undefined,
      (e) => errors.push(e),
    );
    const step = (node: {
      x: number;
      y: number;
      rotation: number;
      scaleX: number;
      scaleY: number;
    }) => edit.update(new Map([[id, applyNodeTransform(base, node)]]));
    return { doc, id, base, edit, step, errors };
  }

  it('a rotate and resize that come back to the start leave the object as it was', () => {
    const { doc, id, base, edit, step, errors } = setup();
    step({ x: 30, y: 0, rotation: 30, scaleX: 2, scaleY: 1.5 });
    expect(getObject(doc, id)).toMatchObject({ rotation: 30, w: 200, h: 75 });
    vi.advanceTimersByTime(LIVE_EDIT_INTERVAL * 2);
    step({ x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1 });
    edit.end();
    expect(getObject(doc, id)).toEqual(base);
    expect(errors).toEqual([]);
  });
});
