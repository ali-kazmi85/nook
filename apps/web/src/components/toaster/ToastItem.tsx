import { useEffect, useRef, useState } from 'react';
import { Toast } from '@/components/Toast';
import type { ToastEntry } from './queue';
import styles from './ToastProvider.module.css';

interface ToastItemProps {
  entry: ToastEntry;
  onDismiss: (id: string) => void;
}

/** One queued toast. Its auto-dismiss timer pauses while hovered or focused. */
export function ToastItem({ entry, onDismiss }: ToastItemProps) {
  const { id, duration } = entry;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const remaining = useRef(duration);
  const paused = hovered || focused;

  useEffect(() => {
    if (remaining.current === null || paused) return;
    const startedAt = Date.now();
    const timer = setTimeout(() => onDismiss(id), remaining.current);
    return () => {
      clearTimeout(timer);
      if (remaining.current !== null) remaining.current -= Date.now() - startedAt;
    };
  }, [id, paused, onDismiss]);

  return (
    <div
      className={styles.item}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') setHovered(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setHovered(false);
      }}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <Toast tone={entry.tone} onDismiss={() => onDismiss(id)}>
        {entry.message}
      </Toast>
    </div>
  );
}
