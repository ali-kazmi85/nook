import { useEffect } from 'react';
import { BoardPage } from '@/board/BoardPage';
import { LandingPage } from '@/landing/LandingPage';
import { replacePath, resolveLocation, usePathname } from '@/router';

export function App() {
  const { route, redirect } = resolveLocation(usePathname());

  useEffect(() => {
    if (redirect) replacePath(redirect);
  }, [redirect]);

  if (route.name === 'board') return <BoardPage key={route.slug} slug={route.slug} />;
  return <LandingPage />;
}
