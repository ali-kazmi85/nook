import type { ConnectionStatus } from '@nook/shared';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { browserEnvironment, createBrowserSocket, syncUrl } from '@/sync/browser';
import { SyncProvider, type SyncRejection } from '@/sync/syncProvider';
import type { BoardDoc } from './boardDocSession';

/**
 * Whether this build talks to the realtime gateway. It follows the deploy's own
 * gate (`includesSyncGateway` in `scripts/vercel-output-plan.mjs`): builds without
 * the gateway (a Vercel build with an unknown environment) keep the board local, with
 * no status shown.
 */
export const SYNC_ENABLED = import.meta.env.VITE_SYNC_GATEWAY === 'true';

/**
 * A board's sync provider shaped for `useSyncExternalStore`: subscribing connects,
 * unsubscribing disconnects. Nothing connects until subscribed, so a session React
 * builds and throws away never opens a socket.
 */
class SyncSession {
  private provider: SyncProvider | null = null;
  private onRejected: ((rejection: SyncRejection) => void) | null = null;

  constructor(
    private readonly slug: string,
    private readonly board: BoardDoc,
  ) {}

  /**
   * Sets who hears the gateway's refusals, apart from the connection, so a new
   * callback never reconnects. Returns a function that removes it.
   */
  readonly listenForRejections = (listener: (rejection: SyncRejection) => void) => {
    this.onRejected = listener;
    return () => {
      if (this.onRejected === listener) this.onRejected = null;
    };
  };

  readonly getSnapshot = (): ConnectionStatus | null => this.provider?.getStatus() ?? null;

  readonly subscribe = (onChange: () => void): (() => void) => {
    const provider = new SyncProvider({
      url: syncUrl(this.slug, window.location),
      doc: this.board.doc,
      awareness: this.board.awareness,
      environment: browserEnvironment,
      createSocket: createBrowserSocket,
      onRejected: (rejection) => this.onRejected?.(rejection),
    });
    this.provider = provider;
    const unsubscribe = provider.subscribe(onChange);
    onChange();
    return () => {
      unsubscribe();
      provider.destroy();
      if (this.provider === provider) this.provider = null;
    };
  };
}

const offSubscribe = () => () => undefined;
const offSnapshot = () => null;

/**
 * Syncs the board with everyone else on it while `connect` is true (the board exists
 * and this build has the gateway), and returns the connection status for the top
 * bar: null while there is nothing to show. `onRejected` hears about every close in
 * which the gateway refused this client's changes (ADR-007 limits).
 */
export function useBoardSync(
  slug: string,
  board: BoardDoc,
  connect: boolean,
  onRejected: (rejection: SyncRejection) => void,
): ConnectionStatus | null {
  const session = useMemo(
    () => (SYNC_ENABLED && connect ? new SyncSession(slug, board) : null),
    [slug, board, connect],
  );
  useEffect(() => session?.listenForRejections(onRejected), [session, onRejected]);
  return useSyncExternalStore(
    session?.subscribe ?? offSubscribe,
    session?.getSnapshot ?? offSnapshot,
  );
}
