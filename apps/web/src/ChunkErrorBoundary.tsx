import { Component, type ReactNode } from 'react';
import { BoardNotice } from '@/board/BoardNotice';
import { Button } from '@/components/Button';
import styles from './App.module.css';

interface State {
  failed: boolean;
}

/** Catches a lazy chunk that failed to load even after `loadChunk`'s one reload. */
export class ChunkErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className={`${styles.fallback} ${styles.centered}`}>
        <BoardNotice
          title="Couldn’t load this nook."
          actions={<Button onClick={() => window.location.reload()}>Reload</Button>}
        >
          <p role="alert">Nook was just updated, or the connection dropped. Reload to continue.</p>
        </BoardNotice>
      </div>
    );
  }
}
