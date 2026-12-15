import { useMemo, useRef, useState, type ReactNode } from 'react';
import { ToastContext, type ToastApi } from './context';
import { createToastEntry, enqueueToast, removeToast, type ToastEntry } from './queue';
import { ToastItem } from './ToastItem';
import styles from './ToastProvider.module.css';

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const version = useRef(0);

  const api = useMemo<ToastApi>(
    () => ({
      show(message, options = {}) {
        version.current += 1;
        const entry = createToastEntry(message, options, version.current);
        setToasts((list) => enqueueToast(list, entry));
        return entry.id;
      },
      dismiss(id) {
        setToasts((list) => removeToast(list, id));
      },
    }),
    [],
  );

  return (
    <ToastContext value={api}>
      {children}
      <section className={styles.region} aria-label="Notifications" aria-live="polite">
        {toasts.map((entry) => (
          <ToastItem key={`${entry.id}#${entry.version}`} entry={entry} onDismiss={api.dismiss} />
        ))}
      </section>
    </ToastContext>
  );
}
