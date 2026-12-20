import type { ConnectionStatus } from '@nook/shared';
import styles from './StatusPill.module.css';

const LABELS: Record<ConnectionStatus, string> = {
  live: 'Live',
  reconnecting: 'Reconnecting',
  syncing: 'Syncing',
  offline: 'Offline',
};

export interface StatusPillProps {
  status: ConnectionStatus;
}

export function StatusPill({ status }: StatusPillProps) {
  return (
    <span role="status" className={`${styles.pill} ${styles[status]}`} data-status={status}>
      <span className={styles.dot} aria-hidden="true" />
      {LABELS[status]}
    </span>
  );
}

export interface StatusDotProps extends StatusPillProps {
  className?: string | undefined;
}

/** The pill's dot alone, for narrow screens: same colors, the state name as its label. */
export function StatusDot({ status, className }: StatusDotProps) {
  return (
    <span
      role="img"
      aria-label={LABELS[status]}
      title={LABELS[status]}
      className={`${styles.compact} ${styles[status]} ${className ?? ''}`}
      data-status={status}
    >
      <span className={styles.dot} />
    </span>
  );
}
