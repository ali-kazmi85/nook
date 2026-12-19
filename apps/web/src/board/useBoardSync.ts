import type { ConnectionStatus } from '@nook/shared';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import { browserEnvironment, createBrowserSocket, syncUrl } from '@/sync/browser';
import { metrics } from '@/sync/metricsBeacon';
import {
  SyncProvider,
  type SyncRejection,
  type SyncReset,
  type SyncResume,
} from '@/sync/syncProvider';
import type { BoardDoc } from './boardDocSession';

/**
 * Whether this build talks to the realtime gateway. It follows the deploy's own
 * gate (`includesSyncGateway` in `scripts/vercel-output-plan.mjs`): builds without
 * the gateway (a Vercel build with an unknown environment) keep the board local, with
 * no status shown.
 */
export const SYNC_ENABLED = import.meta.env.VITE_SYNC_GATEWAY === 'true';

/**
 * What each doc fetched after a refusal carries on to the provider that syncs it next
 * (issue 148), keyed by the doc so it goes with the board it belongs to.
 */
const resumes = new WeakMap<Y.Doc, SyncResume>();

/** Hears about a doc fetched after a refusal, which the board swaps in for its own. */
export type ResetListener = (doc: Y.Doc) => void;

/**
 * A board's sync provider shaped for `useSyncExternalStore`: subscribing connects,
 * unsubscribing disconnects. Nothing connects until subscribed, so a session React
 * builds and throws away never opens a socket.
 */
class SyncSession {
  private provider: SyncProvider | null = null;
  private onRejected: ((rejection: SyncRejection) => void) | null = null;
  private onReset: ResetListener | null = null;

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

  /** Likewise for the doc fetched after a refusal. */
  readonly listenForResets = (listener: ResetListener) => {
    this.onReset = listener;
    return () => {
      if (this.onReset === listener) this.onReset = null;
    };
  };

  /** Hands the fetched doc to the board, or drops it if nothing is listening any more. */
  private readonly reset = ({ doc, ...resume }: SyncReset) => {
    if (!this.onReset) {
      doc.destroy();
      return;
    }
    resumes.set(doc, resume);
    this.onReset(doc);
  };

  readonly getSnapshot = (): ConnectionStatus | null => this.provider?.getStatus() ?? null;

  readonly subscribe = (onChange: () => void): (() => void) => {
    // Only the doc's first provider: one made for it later can't know it is untouched.
    const resumed = resumes.get(this.board.doc);
    resumes.delete(this.board.doc);
    const provider = new SyncProvider({
      url: syncUrl(this.slug, window.location),
      doc: this.board.doc,
      awareness: this.board.awareness,
      environment: browserEnvironment,
      createSocket: createBrowserSocket,
      onRejected: (rejection) => this.onRejected?.(rejection),
      onReset: this.reset,
      onSynced: metrics.synced,
      ...(resumed && { resumed }),
    });
    this.provider = provider;
    const detachMetrics = metrics.attach();
    const unsubscribe = provider.subscribe(onChange);
    onChange();
    return () => {
      unsubscribe();
      provider.destroy();
      detachMetrics();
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
 * which the gateway refused this client's changes (ADR-007 limits), and `onReset`
 * gets the gateway's state in a new doc after it refused a change (issue 148), for the
 * board to swap in.
 */
export function useBoardSync(
  slug: string,
  board: BoardDoc,
  connect: boolean,
  onRejected: (rejection: SyncRejection) => void,
  onReset: ResetListener,
): ConnectionStatus | null {
  const session = useMemo(
    () => (SYNC_ENABLED && connect ? new SyncSession(slug, board) : null),
    [slug, board, connect],
  );
  useEffect(() => session?.listenForRejections(onRejected), [session, onRejected]);
  useEffect(() => session?.listenForResets(onReset), [session, onReset]);
  return useSyncExternalStore(
    session?.subscribe ?? offSubscribe,
    session?.getSnapshot ?? offSnapshot,
  );
}
