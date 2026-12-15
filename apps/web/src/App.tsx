import { useEffect, useState } from 'react';
import type { HealthResponse } from '@nook/shared';
import { fetchHealth } from '@/api/health';

type HealthState =
  | { status: 'loading' }
  | { status: 'ok'; health: HealthResponse }
  | { status: 'error'; message: string };

export function App() {
  const [state, setState] = useState<HealthState>({ status: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal)
      .then((health) => setState({ status: 'ok', health }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          status: 'error',
          message: error instanceof Error ? error.message : 'Unknown error',
        });
      });
    return () => controller.abort();
  }, []);

  return (
    <main>
      <h1>Nook</h1>
      <p>One name. One space. Everyone together.</p>
      <p role="status" data-testid="api-health">
        {state.status === 'loading' && 'Checking API…'}
        {state.status === 'ok' && `API ok · version ${state.health.version}`}
        {state.status === 'error' && `API unavailable: ${state.message}`}
      </p>
    </main>
  );
}
