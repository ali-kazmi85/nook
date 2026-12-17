import {
  cursorSchema,
  participantIdentitySchema,
  type ParticipantColor,
  type ParticipantIdentity,
} from '@nook/shared';
import type { Awareness } from 'y-protocols/awareness';
import type { Participant } from '@/components/AvatarStack';
import type { Point } from '@/canvas/camera';
import { SELF_COLOR, SHARED_COLORS, pickParticipantColor } from './colors';

/** Someone else's tab on the board, once it has joined (published who it is). */
export interface RemotePresence extends ParticipantIdentity {
  clientId: number;
  /** World coordinates, or null while their pointer is off the canvas. */
  cursor: Point | null;
}

/** This tab's participant, once joined. */
export interface Self {
  id: string;
  name: string;
}

/**
 * The other tabs' presence states that carry a valid identity, checked like any input
 * (rule 5), in the order the awareness holds them. Includes this participant's other
 * tabs; callers decide what to do with those.
 */
export function remotePresences(awareness: Awareness): RemotePresence[] {
  const result: RemotePresence[] = [];
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === awareness.clientID) continue;
    const identity = participantIdentitySchema.safeParse(state);
    if (!identity.success) continue;
    const cursor = cursorSchema.safeParse((state as { cursor?: unknown }).cursor);
    result.push({ ...identity.data, clientId, cursor: cursor.success ? cursor.data : null });
  }
  return result;
}

/**
 * Who is on the board (RT-04): this participant first, in clay, then everyone else
 * once each, however many tabs they have open (deduped by participant id).
 */
export function participantsOf(
  remotes: readonly RemotePresence[],
  self: Self | null,
): Participant[] {
  const seen = new Set<string>();
  const result: Participant[] = [];
  if (self) {
    seen.add(self.id);
    result.push({ id: self.id, name: self.name, color: SELF_COLOR });
  }
  for (const remote of remotes) {
    if (seen.has(remote.participantId)) continue;
    seen.add(remote.participantId);
    result.push({ id: remote.participantId, name: remote.name, color: remote.color });
  }
  return result;
}

/**
 * The color this tab should publish. A first pick reuses the color of this participant's
 * other tab if there is one, else avoids colors others use. Afterwards the color is kept
 * unless someone else has it and wins the tie (lower awareness client id, the same rule
 * on every client, so two simultaneous joiners never both move), and a free color exists.
 */
export function resolveColor(
  current: ParticipantColor | null,
  remotes: readonly RemotePresence[],
  ownClientId: number,
  selfId: string,
): ParticipantColor {
  const others = remotes.filter((remote) => remote.participantId !== selfId);
  const taken = others.map((remote) => remote.color);
  if (current === null) {
    const twin = remotes.find((remote) => remote.participantId === selfId);
    return twin?.color ?? pickParticipantColor(taken);
  }
  const contested = others.some(
    (remote) => remote.color === current && remote.clientId < ownClientId,
  );
  if (!contested) return current;
  return SHARED_COLORS.find((color) => !taken.includes(color)) ?? current;
}

export interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}

/** True when a change touches someone other than this tab. */
export function changedOthers(
  awareness: Awareness,
  { added, updated, removed }: AwarenessChange,
): boolean {
  return [...added, ...updated, ...removed].some((id) => id !== awareness.clientID);
}

const participantsKey = (participants: readonly Participant[]) =>
  participants.map(({ id, name, color }) => `${id}\u0000${name}\u0000${color}`).join('\u0001');

/**
 * `participantsOf` the awareness as a `useSyncExternalStore` source. Cursor moves change
 * the awareness many times a second; the snapshot only changes when the list does.
 */
export function createParticipantStore(awareness: Awareness, self: Self | null) {
  let snapshot: readonly Participant[] = [];
  let key: string | null = null;
  /** Recomputes the list; true if it changed. */
  function refresh(): boolean {
    const next = participantsOf(remotePresences(awareness), self);
    const nextKey = participantsKey(next);
    if (nextKey === key) return false;
    snapshot = next;
    key = nextKey;
    return true;
  }
  refresh();
  return {
    subscribe(onChange: () => void): () => void {
      // Whatever changed before subscribing shows up in the snapshot React reads next.
      refresh();
      function onAwarenessChange(change: AwarenessChange) {
        if (changedOthers(awareness, change) && refresh()) onChange();
      }
      awareness.on('change', onAwarenessChange);
      return () => awareness.off('change', onAwarenessChange);
    },
    getSnapshot(): readonly Participant[] {
      return snapshot;
    },
  };
}
