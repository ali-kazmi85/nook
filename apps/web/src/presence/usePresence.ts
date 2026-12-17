import type { ParticipantColor } from '@nook/shared';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import type { Participant } from '@/components/AvatarStack';
import {
  changedOthers,
  createParticipantStore,
  remotePresences,
  resolveColor,
  type AwarenessChange,
  type Self,
} from './participants';

/** Takes this tab's identity out of its presence, unless the awareness has gone. */
function withdrawIdentity(awareness: Awareness) {
  const state = awareness.getLocalState();
  if (!state) return;
  const identity = new Set(['participantId', 'name', 'color']);
  awareness.setLocalState(
    Object.fromEntries(Object.entries(state).filter(([field]) => !identity.has(field))),
  );
}

/**
 * Publishes who this tab is (participant id, name and color) once it has joined and
 * `ready` says others' presence is known, so its color can avoid theirs. A clash with a
 * simultaneous joiner is settled by `resolveColor` as their states arrive.
 */
function usePublishedIdentity(awareness: Awareness, self: Self | null, ready: boolean) {
  const id = self?.id;
  const name = self?.name;
  useEffect(() => {
    if (id === undefined || name === undefined || !ready) return;
    const selfId = id;
    let color: ParticipantColor | null = null;
    function publish() {
      // A closed board's awareness has no local state, and must not get one back.
      if (awareness.getLocalState() === null) return;
      const next = resolveColor(color, remotePresences(awareness), awareness.clientID, selfId);
      if (next === color) return;
      color = next;
      awareness.setLocalState({
        ...awareness.getLocalState(),
        participantId: selfId,
        name,
        color,
      });
    }
    function onChange(change: AwarenessChange) {
      if (changedOthers(awareness, change)) publish();
    }
    publish();
    awareness.on('change', onChange);
    return () => {
      awareness.off('change', onChange);
      withdrawIdentity(awareness);
    };
  }, [awareness, id, name, ready]);
}

/**
 * This participant's presence on the board (PRD 4.4, RT-04): publishes who they are and
 * returns everyone here, this participant first.
 */
export function usePresence(
  awareness: Awareness,
  self: Self | null,
  ready: boolean,
): readonly Participant[] {
  usePublishedIdentity(awareness, self, ready);
  const id = self?.id;
  const name = self?.name;
  const store = useMemo(
    () =>
      createParticipantStore(
        awareness,
        id === undefined || name === undefined ? null : { id, name },
      ),
    [awareness, id, name],
  );
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
