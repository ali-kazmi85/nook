import { participantColors } from '@nook/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  createParticipantStore,
  participantsOf,
  remotePresences,
  resolveColor,
  type RemotePresence,
} from './participants';

const [clay, sage, blue, plum, ochre] = participantColors;

const open: Awareness[] = [];
function tab(): Awareness {
  const awareness = new Awareness(new Y.Doc());
  open.push(awareness);
  return awareness;
}
afterEach(() => {
  for (const awareness of open.splice(0)) awareness.destroy();
});

/** Sends `from`'s own state to `to`, as the sync gateway would. */
function relay(from: Awareness, to: Awareness) {
  applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [from.clientID]), 'remote');
}

const remote = (
  clientId: number,
  participantId: string,
  color: RemotePresence['color'],
): RemotePresence => ({ clientId, participantId, name: participantId, color, cursor: null });

describe('remotePresences', () => {
  it('reads others’ identity and cursor, never this tab’s own state', () => {
    const me = tab();
    const ada = tab();
    me.setLocalState({ participantId: 'p-me', name: 'Me', color: sage });
    ada.setLocalState({ participantId: 'p-ada', name: 'Ada', color: blue, cursor: { x: 1, y: 2 } });
    relay(ada, me);
    expect(remotePresences(me)).toEqual([
      {
        clientId: ada.clientID,
        participantId: 'p-ada',
        name: 'Ada',
        color: blue,
        cursor: { x: 1, y: 2 },
      },
    ]);
  });

  it('skips tabs that haven’t joined or send an invalid identity, and drops a bad cursor', () => {
    const me = tab();
    const states = [
      { cursor: { x: 1, y: 1 } },
      { participantId: 'p-1', name: 'No color' },
      { participantId: 'p-2', name: 'Forged', color: 'url(https://example.com/x)' },
      { participantId: 'has space', name: 'Bad id', color: sage },
      { participantId: 'p-3', name: '', color: sage },
      { participantId: 'p-4', name: 'Bad cursor', color: plum, cursor: { x: 'left' } },
    ];
    for (const state of states) {
      const other = tab();
      other.setLocalState(state);
      relay(other, me);
    }
    expect(remotePresences(me).map(({ name, cursor }) => ({ name, cursor }))).toEqual([
      { name: 'Bad cursor', cursor: null },
    ]);
  });
});

describe('participantsOf', () => {
  it('is just this participant, in clay, when alone', () => {
    expect(participantsOf([], { id: 'p-me', name: 'Me' })).toEqual([
      { id: 'p-me', name: 'Me', color: clay },
    ]);
  });

  it('counts each participant once however many tabs they have, this one first', () => {
    const remotes = [
      remote(5, 'p-ada', sage),
      remote(6, 'p-ada', sage),
      remote(7, 'p-me', blue),
      remote(8, 'p-bo', plum),
    ];
    expect(participantsOf(remotes, { id: 'p-me', name: 'Me' })).toEqual([
      { id: 'p-me', name: 'Me', color: clay },
      { id: 'p-ada', name: 'p-ada', color: sage },
      { id: 'p-bo', name: 'p-bo', color: plum },
    ]);
  });

  it('lists only others before this participant joins', () => {
    expect(participantsOf([remote(5, 'p-ada', sage)], null)).toEqual([
      { id: 'p-ada', name: 'p-ada', color: sage },
    ]);
  });
});

describe('resolveColor', () => {
  it('first picks a color nobody else on the board uses', () => {
    expect(resolveColor(null, [], 10, 'p-me')).toBe(sage);
    expect(
      resolveColor(null, [remote(5, 'p-ada', sage), remote(6, 'p-bo', blue)], 10, 'p-me'),
    ).toBe(plum);
  });

  it('first takes the color of this participant’s other tab, so both look the same', () => {
    expect(
      resolveColor(null, [remote(5, 'p-ada', sage), remote(6, 'p-me', ochre)], 10, 'p-me'),
    ).toBe(ochre);
  });

  it('keeps its color unless someone with priority (lower client id) has it too', () => {
    const others = [remote(5, 'p-ada', sage), remote(20, 'p-bo', blue)];
    expect(resolveColor(blue, others, 10, 'p-me')).toBe(blue);
    expect(resolveColor(sage, others, 10, 'p-me')).toBe(plum);
    // Its own other tab sharing the color is no clash.
    expect(resolveColor(ochre, [remote(5, 'p-me', ochre)], 10, 'p-me')).toBe(ochre);
  });

  it('keeps a clashing color when no color is free', () => {
    const full = [
      remote(1, 'p-a', sage),
      remote(2, 'p-b', blue),
      remote(3, 'p-c', plum),
      remote(4, 'p-d', ochre),
    ];
    expect(resolveColor(blue, full, 10, 'p-me')).toBe(blue);
    expect(resolveColor(null, full, 10, 'p-me')).toBe(sage);
  });

  it('keeps one participant’s tabs in one color when someone else clashes with them', () => {
    // Alice's tabs are clients 3 and 9; Bob (5) joined with her color at the same time.
    const tab1 = remote(3, 'p-alice', sage);
    const tab2 = remote(9, 'p-alice', sage);
    const bob = remote(5, 'p-bob', sage);
    const aliceColor = resolveColor(sage, [tab2, bob], tab1.clientId, 'p-alice');
    const bobColor = resolveColor(sage, [tab1, tab2], bob.clientId, 'p-bob');
    expect(resolveColor(sage, [tab1, bob], tab2.clientId, 'p-alice')).toBe(aliceColor);
    expect(aliceColor).toBe(sage);
    expect(bobColor).toBe(blue);
  });

  it('follows its lead tab (lowest client id) when that tab changes color', () => {
    const lead = remote(3, 'p-alice', plum);
    expect(resolveColor(sage, [lead, remote(1, 'p-bob', blue)], 9, 'p-alice')).toBe(plum);
    expect(resolveColor(null, [remote(12, 'p-alice', ochre), lead], 9, 'p-alice')).toBe(plum);
  });

  it('settles two tabs that joined with the same color: only the later client id moves', () => {
    const early = remote(3, 'p-early', sage);
    const late = remote(9, 'p-late', sage);
    expect(resolveColor(sage, [late], early.clientId, 'p-early')).toBe(sage);
    expect(resolveColor(sage, [early], late.clientId, 'p-late')).toBe(blue);
  });
});

describe('createParticipantStore', () => {
  it('changes when someone joins, renames or leaves, not when they move their cursor', () => {
    const me = tab();
    const ada = tab();
    const store = createParticipantStore(me, { id: 'p-me', name: 'Me' });
    const onChange = vi.fn();
    const unsubscribe = store.subscribe(onChange);
    expect(store.getSnapshot()).toHaveLength(1);

    ada.setLocalState({ participantId: 'p-ada', name: 'Ada', color: sage });
    relay(ada, me);
    expect(store.getSnapshot().map((p) => p.name)).toEqual(['Me', 'Ada']);
    expect(onChange).toHaveBeenCalledTimes(1);

    const before = store.getSnapshot();
    ada.setLocalStateField('cursor', { x: 5, y: 5 });
    relay(ada, me);
    me.setLocalStateField('cursor', { x: 1, y: 1 });
    expect(store.getSnapshot()).toBe(before);
    expect(onChange).toHaveBeenCalledTimes(1);

    removeAwarenessStates(me, [ada.clientID], 'remote');
    expect(store.getSnapshot().map((p) => p.name)).toEqual(['Me']);
    expect(onChange).toHaveBeenCalledTimes(2);

    unsubscribe();
    relay(ada, me);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('picks up changes made between creating the store and subscribing to it', () => {
    const me = tab();
    const ada = tab();
    const store = createParticipantStore(me, null);
    ada.setLocalState({ participantId: 'p-ada', name: 'Ada', color: sage });
    relay(ada, me);
    const unsubscribe = store.subscribe(() => undefined);
    expect(store.getSnapshot().map((p) => p.name)).toEqual(['Ada']);
    unsubscribe();
  });
});
