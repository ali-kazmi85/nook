import { participantColors } from '@nook/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { parsedState } from './parsedState';

const [, sage] = participantColors;
const drawing = { points: [0, 0, 10, 5], color: 'ink', width: 3 };

const open: Awareness[] = [];
afterEach(() => {
  for (const awareness of open.splice(0)) awareness.destroy();
});

describe('parsedState', () => {
  it('reads each field on its own, nulling the invalid ones', () => {
    expect(
      parsedState({
        participantId: 'p-1',
        name: 'Ada',
        color: sage,
        cursor: { x: 1, y: 2 },
        drawing,
        selection: ['a', 'b'],
        editing: 'b',
      }),
    ).toEqual({
      identity: { participantId: 'p-1', name: 'Ada', color: sage },
      color: sage,
      cursor: { x: 1, y: 2 },
      drawing,
      selection: ['a', 'b'],
      editing: 'b',
    });
    expect(
      parsedState({
        color: sage,
        cursor: { x: 'left' },
        drawing: { points: [0, 0, 1] },
        selection: ['a', 7],
        editing: '',
      }),
    ).toEqual({
      identity: null,
      color: sage,
      cursor: null,
      drawing: null,
      selection: [],
      editing: null,
    });
  });

  it('parses each state received once, however often it is read', () => {
    const me = new Awareness(new Y.Doc());
    const them = new Awareness(new Y.Doc());
    open.push(me, them);
    const relay = () =>
      applyAwarenessUpdate(me, encodeAwarenessUpdate(them, [them.clientID]), 'remote');

    them.setLocalState({ participantId: 'p-1', name: 'Ada', color: sage, cursor: { x: 1, y: 1 } });
    relay();
    const first = me.getStates().get(them.clientID) ?? {};
    expect(parsedState(first)).toBe(parsedState(first));

    them.setLocalStateField('cursor', { x: 2, y: 2 });
    relay();
    const second = me.getStates().get(them.clientID) ?? {};
    // A new update is a new state object, so it is read afresh.
    expect(second).not.toBe(first);
    expect(parsedState(second).cursor).toEqual({ x: 2, y: 2 });
  });
});
