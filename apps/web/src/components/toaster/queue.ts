import type { ToastTone } from '@/components/Toast';

export interface ToastOptions {
  tone?: ToastTone;
  /** Milliseconds before auto-dismiss. `null` keeps the toast until dismissed. */
  duration?: number | null;
  /** Toasts with the same id replace each other. Defaults to tone plus message. */
  id?: string;
}

export interface ToastEntry {
  id: string;
  message: string;
  tone: ToastTone;
  duration: number | null;
  /** Bumped on every show, so a repeated toast restarts its timer. */
  version: number;
}

export const MAX_VISIBLE_TOASTS = 3;

export const DEFAULT_TOAST_DURATION: Record<ToastTone, number> = {
  neutral: 4000,
  error: 6000,
};

export function createToastEntry(
  message: string,
  options: ToastOptions,
  version: number,
): ToastEntry {
  const tone = options.tone ?? 'neutral';
  return {
    id: options.id ?? `${tone}:${message}`,
    message,
    tone,
    duration: options.duration === undefined ? DEFAULT_TOAST_DURATION[tone] : options.duration,
    version,
  };
}

/**
 * Appends a toast as the newest, replacing any with the same id. On overflow the oldest neutral
 * toast is evicted first; errors are evicted only when no older neutral toast remains.
 */
export function enqueueToast(toasts: readonly ToastEntry[], entry: ToastEntry): ToastEntry[] {
  const older = toasts.filter((t) => t.id !== entry.id);
  while (older.length >= MAX_VISIBLE_TOASTS) {
    const neutral = older.findIndex((t) => t.tone === 'neutral');
    older.splice(neutral === -1 ? 0 : neutral, 1);
  }
  return [...older, entry];
}

export function removeToast(toasts: readonly ToastEntry[], id: string): ToastEntry[] {
  return toasts.filter((t) => t.id !== id);
}
