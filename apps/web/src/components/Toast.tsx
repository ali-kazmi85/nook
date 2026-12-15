import { CircleAlert, X } from 'lucide-react';
import type { ReactNode } from 'react';
import styles from './Toast.module.css';

export type ToastTone = 'neutral' | 'error';

export interface ToastProps {
  children: ReactNode;
  tone?: ToastTone;
  action?: ReactNode;
  onDismiss?: () => void;
}

export function Toast({ children, tone = 'neutral', action, onDismiss }: ToastProps) {
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} className={styles.toast}>
      {tone === 'error' && <CircleAlert className={styles.icon} size={18} strokeWidth={1.75} />}
      <span className={styles.message}>{children}</span>
      {action}
      {onDismiss && (
        <button type="button" className={styles.dismiss} onClick={onDismiss} aria-label="Dismiss">
          <X size={18} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
