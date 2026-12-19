import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimHandedOffBoard, handOffBoard, peekHandedOffBoard } from './boardHandoff';

const board = { slug: 'design-sync', displayName: 'Design Sync' };

/** A board page mounting for `slug`: StrictMode's double render and double effect. */
function mountBoardPage(slug: string, attempts = 1) {
  const handedOff = peekHandedOffBoard(slug);
  expect(peekHandedOffBoard(slug)).toEqual(handedOff);
  const skipped: boolean[] = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    skipped.push(claimHandedOffBoard(handedOff, slug, attempt));
    if (attempt === 0) skipped.push(claimHandedOffBoard(handedOff, slug, attempt));
  }
  return { handedOff, skipped };
}

describe('the board handoff from the landing page (#61)', () => {
  beforeEach(() => {
    vi.stubGlobal('window', new EventTarget());
  });

  afterEach(() => {
    claimHandedOffBoard(null, '', 0);
    vi.unstubAllGlobals();
  });

  it('gives the board page its board once, through both StrictMode effects', () => {
    handOffBoard({ ...board, created: true } as typeof board);

    const first = mountBoardPage(board.slug);
    expect(first.handedOff).toEqual(board);
    expect(first.skipped).toEqual([true, true]);

    // Nothing left for the next board page: it looks the board up.
    const again = mountBoardPage(board.slug);
    expect(again).toEqual({ handedOff: null, skipped: [false, false] });
  });

  it('keeps only the slug and display name of what it was given', () => {
    handOffBoard({ ...board, created: false, id: 42 } as typeof board);

    expect(peekHandedOffBoard(board.slug)).toStrictEqual(board);
  });

  it('a retry always looks the board up', () => {
    handOffBoard(board);

    expect(mountBoardPage(board.slug, 3).skipped).toEqual([true, true, false, false]);
  });

  it('a history traversal drops a board no page took', () => {
    handOffBoard(board);
    window.dispatchEvent(new Event('popstate'));

    expect(mountBoardPage(board.slug)).toEqual({ handedOff: null, skipped: [false, false] });
  });

  it('a traversal after the page took it changes nothing, and stops listening', () => {
    const remove = vi.spyOn(window, 'removeEventListener');
    handOffBoard(board);
    mountBoardPage(board.slug);
    expect(remove).toHaveBeenCalledWith('popstate', expect.any(Function));

    handOffBoard(board);
    window.dispatchEvent(new Event('popstate'));
    expect(peekHandedOffBoard(board.slug)).toBeNull();
  });

  // Every slug pairing and order a landing page and a board page can meet in.
  const slugs = ['design-sync', 'Design-Sync', 'design-sync-2', 'हिन्दी-टीम', 'ü', ' ', ''];
  const cases = slugs.flatMap((handed) =>
    slugs.flatMap((route) =>
      (['mount', 'popstate-then-mount', 'second-handoff-then-mount'] as const).map((order) => ({
        handed,
        route,
        order,
      })),
    ),
  );

  it.each(cases)(
    'handed $handed, route $route, $order: used only for its own slug, once',
    ({ handed, route, order }) => {
      handOffBoard({ slug: handed, displayName: 'Board' });
      if (order === 'popstate-then-mount') window.dispatchEvent(new Event('popstate'));
      if (order === 'second-handoff-then-mount') {
        handOffBoard({ slug: `${handed}-other`, displayName: 'Other' });
      }

      const usable = order === 'mount' && handed === route;
      const page = mountBoardPage(route);
      expect(page.skipped).toEqual([usable, usable]);
      expect(page.handedOff).toEqual(usable ? { slug: handed, displayName: 'Board' } : null);
      // Whatever happened, the handoff is gone, also for its own slug.
      expect(peekHandedOffBoard(handed)).toBeNull();
      expect(peekHandedOffBoard(`${handed}-other`)).toBeNull();
    },
  );
});
