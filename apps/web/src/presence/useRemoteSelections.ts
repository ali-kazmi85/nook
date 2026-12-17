import { useMemo, useSyncExternalStore } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import { createRemoteSelectionStore, type RemoteSelection } from './remoteSelections';

/** What everyone else has selected or is editing on the board (RT-05). */
export function useRemoteSelections(
  awareness: Awareness,
  selfId: string | null,
): readonly RemoteSelection[] {
  const store = useMemo(() => createRemoteSelectionStore(awareness, selfId), [awareness, selfId]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
