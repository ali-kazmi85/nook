import { BoardPlaceholder } from '@/board/BoardPlaceholder';
import { LandingPage } from '@/landing/LandingPage';
import { matchRoute, usePathname } from '@/router';

export function App() {
  const route = matchRoute(usePathname());
  if (route.name === 'board') return <BoardPlaceholder key={route.slug} slug={route.slug} />;
  return <LandingPage />;
}
