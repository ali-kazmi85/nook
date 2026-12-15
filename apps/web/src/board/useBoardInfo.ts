import type { BoardInfo } from '@nook/shared';
import { useCallback, useEffect, useState } from 'react';
import {
  lookupBoard,
  resolveBoard,
  type BoardsRequestFailure,
  type ResolveBoardResult,
} from '@/api/boards';

export type BoardInfoState =
  | { status: 'loading' }
  | { status: 'ready'; board: BoardInfo }
  | { status: 'missing' }
  | { status: 'error'; failure: BoardsRequestFailure };

export type CreateBoardOutcome = { ok: true } | Exclude<ResolveBoardResult, { ok: true }>;

/**
 * Loads a board's metadata. Opening a link never creates a board: a missing one waits
 * for `create()`, so a mistyped or crawled link doesn't leave an empty board behind.
 */
export function useBoardInfo(slug: string) {
  const [state, setState] = useState<BoardInfoState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    lookupBoard(slug, controller.signal).then(
      (result) => {
        if (result.ok) setState({ status: 'ready', board: result.board });
        else if (result.kind === 'not-found') setState({ status: 'missing' });
        else setState({ status: 'error', failure: result });
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [slug, attempt]);

  const retry = useCallback(() => {
    setState({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);

  const create = useCallback(async (): Promise<CreateBoardOutcome> => {
    const result = await resolveBoard(slug);
    if (!result.ok) return result;
    setState({
      status: 'ready',
      board: { slug: result.board.slug, displayName: result.board.displayName },
    });
    return { ok: true };
  }, [slug]);

  return { state, retry, create };
}
