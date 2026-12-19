import { lazy, Suspense, useEffect } from 'react';
import { ChunkErrorBoundary } from '@/ChunkErrorBoundary';
import { loadChunk } from '@/chunkReload';
import { LandingPage } from '@/landing/LandingPage';
import { replacePath, resolveLocation, usePathname } from '@/router';
import { StyleGuidePage } from '@/styleguide/route';
import styles from './App.module.css';

// The board pulls in Konva and Yjs; the landing page shouldn't download them.
const BoardPage = lazy(() =>
  loadChunk(() => import('@/board/BoardPage')).then((m) => ({ default: m.BoardPage })),
);

/** Plain paper while the board's code loads, so the page doesn't flash white. */
function BoardFallback() {
  return (
    <div className={styles.fallback}>
      <p className={styles.visuallyHidden} role="status">
        Opening the board…
      </p>
    </div>
  );
}

export function App() {
  const { route, redirect } = resolveLocation(usePathname());

  useEffect(() => {
    if (redirect) replacePath(redirect);
  }, [redirect]);

  if (route.name === 'board') {
    return (
      <ChunkErrorBoundary>
        <Suspense fallback={<BoardFallback />}>
          <BoardPage key={route.slug} slug={route.slug} />
        </Suspense>
      </ChunkErrorBoundary>
    );
  }
  if (route.name === 'styleguide' && StyleGuidePage) {
    return (
      <ChunkErrorBoundary>
        <Suspense>
          <StyleGuidePage />
        </Suspense>
      </ChunkErrorBoundary>
    );
  }
  return <LandingPage />;
}
