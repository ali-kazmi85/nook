import { Lock } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { useToast } from '@/components/toaster';
import { BoardCanvas } from '@/canvas/BoardCanvas';
import type { StopEditingReason } from '@/canvas/TextEditor';
import {
  OFFLINE_CACHE_UNAVAILABLE_MESSAGE,
  requestFailureMessage,
  syncRejectionNotice,
} from '@/messages';
import { loadSessionDisplayName, saveDisplayName } from '@/session/displayName';
import { usePresence } from '@/presence/usePresence';
import { participantId } from '@/session/participantId';
import { ToolRail } from '@/tools/ToolRail';
import { DEFAULT_TOOL, type ToolId } from '@/tools/tools';
import { useUndo } from '@/history/useUndo';
import { useToolShortcuts } from '@/tools/useToolShortcuts';
import type { SyncRejection } from '@/sync/syncProvider';
import { BoardNotice } from './BoardNotice';
import { BoardTopBar } from './BoardTopBar';
import { EmptyBoard } from './EmptyBoard';
import { JoinCard } from './JoinCard';
import { useBoardDoc } from './useBoardDoc';
import { useBoardInfo } from './useBoardInfo';
import { SYNC_ENABLED, useBoardSync } from './useBoardSync';
import { focusBoardFromPointer, useBackGuard, useBoardFocus } from './useBoardFocus';
import styles from './BoardPage.module.css';

/**
 * `/b/:slug`: the board shell. Without a display name for this tab it shows the join
 * card over the blurred, inert board; the board's metadata loads meanwhile.
 */
export function BoardPage({ slug }: { slug: string }) {
  const [displayName, setDisplayName] = useState(loadSessionDisplayName);
  const [selfId] = useState(() => participantId());
  const { state, retry, create } = useBoardInfo(slug);
  const { board, cacheUnavailable, replaceDoc } = useBoardDoc(slug);
  const { doc, awareness } = board;
  const canvas = useRef<HTMLElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const [tool, setTool] = useState<ToolId>(DEFAULT_TOOL);
  const [editingId, setEditingId] = useState<string | null>(null);
  const joined = displayName !== '';
  const title = state.status === 'ready' ? state.board.displayName : slug;

  const toast = useToast();
  // The gateway refused a change because the board reached its size limit (ADR-007).
  const [readOnly, setReadOnly] = useState(false);
  const syncRejected = useCallback(
    (rejection: SyncRejection) => {
      const notice = syncRejectionNotice(rejection);
      if (notice.readOnly) setReadOnly(true);
      // Repeats of one refusal (every reconnect resends the change) replace each other.
      toast.show(notice.message, { tone: 'error', ...(notice.readOnly && { duration: null }) });
    },
    [toast],
  );

  const open = joined && state.status === 'ready';
  // Once the cache is gone (it never comes back on this page): the board still works and
  // syncs, but offline edits won't survive a reload.
  useEffect(() => {
    if (open && cacheUnavailable) toast.show(OFFLINE_CACHE_UNAVAILABLE_MESSAGE, { duration: 8000 });
  }, [open, cacheUnavailable, toast]);
  // Editing needs a board that can still take changes; looking around doesn't.
  const interactive = open && !readOnly;
  const status = useBoardSync(slug, board, state.status === 'ready', syncRejected, replaceDoc);
  // A doc swapped in after a refusal (issue 148) may not hold the object being edited.
  const [editedDoc, setEditedDoc] = useState(doc);
  if (editedDoc !== doc) {
    setEditedDoc(doc);
    setEditingId(null);
  }
  // Others' presence is known once the board has synced (the gateway sends it first),
  // so this participant's color can avoid theirs. Without the gateway, nobody else is here.
  const [synced, setSynced] = useState(false);
  if (status === 'live' && !synced) setSynced(true);
  const self = useMemo(
    () => (joined ? { id: selfId, name: displayName } : null),
    [joined, selfId, displayName],
  );
  // Likewise whether the board is empty: before the first sync, the doc may not have loaded.
  const loaded = synced || !SYNC_ENABLED;
  const participants = usePresence(awareness, self, loaded);
  useToolShortcuts({ enabled: interactive, editing: editingId !== null, onTool: setTool });
  const history = useUndo(doc, interactive);
  useBackGuard();
  useBoardFocus(canvas, shell, joined);

  const stopEditing = useCallback((reason: StopEditingReason) => {
    setEditingId(null);
    // Escape hands the keyboard back to the board, so shortcuts work again.
    if (reason === 'escape') canvas.current?.focus();
  }, []);

  // A press outside the open Export menu closes it and gives the keys to the board.
  const focusBoard = useCallback(() => focusBoardFromPointer(canvas.current), []);

  function join(name: string, byPointer: boolean) {
    saveDisplayName(name);
    setDisplayName(name);
    // The ring shows after joining from the keyboard, not after a click.
    requestAnimationFrame(() =>
      byPointer ? focusBoardFromPointer(canvas.current) : canvas.current?.focus(),
    );
  }

  return (
    <div className={styles.page}>
      <div
        ref={shell}
        className={joined ? styles.shell : `${styles.shell} ${styles.blurred}`}
        inert={!joined}
      >
        <BoardTopBar
          slug={slug}
          title={title}
          status={status}
          participants={participants}
          doc={doc}
          exportable={open}
          onFocusBoard={focusBoard}
        />
        <main
          ref={canvas}
          className={styles.canvas}
          tabIndex={0}
          data-board-surface
          aria-label="Board"
          aria-busy={state.status === 'loading'}
        >
          <BoardCanvas
            doc={doc}
            awareness={awareness}
            selfId={self?.id ?? null}
            interactive={open}
            editable={!readOnly}
            tool={readOnly ? 'hand' : tool}
            onToolChange={setTool}
            editingId={editingId}
            onEdit={setEditingId}
            onStopEditing={stopEditing}
            empty={
              interactive &&
              loaded && <EmptyBoard slug={slug} title={title} onToolChange={setTool} />
            }
          />
          {open && readOnly && (
            <p className={styles.readOnly}>
              <Lock size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>
                <strong>Read-only.</strong> This board has reached its 20 MB size limit, so new
                changes can’t be saved. You can still look around and see others’ changes.
              </span>
            </p>
          )}
          {interactive && (
            <ToolRail
              tool={tool}
              onToolChange={setTool}
              canUndo={history.canUndo}
              canRedo={history.canRedo}
              onUndo={history.undo}
              onRedo={history.redo}
            />
          )}
          <BoardState slug={slug} state={state} retry={retry} create={create} />
        </main>
      </div>
      {!joined && (
        <div className={styles.overlay}>
          <JoinCard title={title} onJoin={join} />
        </div>
      )}
    </div>
  );
}

type BoardStateProps = ReturnType<typeof useBoardInfo> & { slug: string };

function BoardState({ slug, state, retry, create }: BoardStateProps) {
  const toast = useToast();
  const [creating, setCreating] = useState(false);

  async function createBoard() {
    if (creating) return;
    setCreating(true);
    const outcome = await create();
    setCreating(false);
    if (outcome.ok) return;
    const message =
      outcome.kind === 'invalid-name' ? outcome.message : requestFailureMessage(outcome);
    toast.show(message, { tone: 'error' });
  }

  if (state.status === 'loading') {
    return (
      <p className={styles.visuallyHidden} role="status">
        Opening the board…
      </p>
    );
  }
  if (state.status === 'missing') {
    return (
      <BoardNotice
        title="This nook doesn’t exist yet."
        actions={
          <>
            <Button aria-disabled={creating || undefined} onClick={createBoard}>
              {creating ? 'Creating…' : 'Create it'}
            </Button>
            <a href="/">Back to start</a>
          </>
        }
      >
        <p>
          Nobody has opened <strong>{slug}</strong> yet. Create it?
        </p>
      </BoardNotice>
    );
  }
  if (state.status === 'error') {
    return (
      <BoardNotice
        title="Couldn’t open this nook."
        actions={
          <Button variant="secondary" onClick={retry}>
            Try again
          </Button>
        }
      >
        <p role="alert">{requestFailureMessage(state.failure)}</p>
      </BoardNotice>
    );
  }
  return null;
}
