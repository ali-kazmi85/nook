import { Maximize, Minus, Plus } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { MAX_ZOOM, MIN_ZOOM, zoomLabel } from './camera';
import styles from './ZoomControls.module.css';

/** The live region waits until the zoom settles, so wheel and pinch don't flood it. */
const ANNOUNCE_DELAY_MS = 300;

const ICON = { size: 18, strokeWidth: 1.75, 'aria-hidden': true } as const;

function commandKey(): string {
  return /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl+';
}

export interface ZoomControlsProps {
  zoom: number;
  onZoomIn(): void;
  onZoomOut(): void;
  onReset(): void;
  /** Absent when there is nothing to fit (an empty board, 04-board-empty.png). */
  onFit?: (() => void) | undefined;
}

interface ControlProps {
  label: string;
  title: string;
  disabled?: boolean;
  onClick(): void;
  className?: string | undefined;
  children: ReactNode;
}

/** `aria-disabled` keeps focus on the button when it reaches a limit. */
function Control({ label, title, disabled, onClick, className, children }: ControlProps) {
  return (
    <button
      type="button"
      className={className ?? styles.button}
      aria-label={label}
      title={title}
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
    >
      {children}
    </button>
  );
}

/** `value`, once it has stopped changing for `delay` ms. */
function useSettled<T>(value: T, delay: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

/** Bottom-right zoom card (02-board-active.png): − / % / + | fit-to-content (CAN-08). */
export function ZoomControls({ zoom, onZoomIn, onZoomOut, onReset, onFit }: ZoomControlsProps) {
  const label = zoomLabel(zoom);
  const announced = useSettled(label, ANNOUNCE_DELAY_MS);
  const command = commandKey();
  return (
    <div role="group" aria-label="Zoom" className={styles.controls}>
      <Control label="Zoom out" title="Zoom out" disabled={zoom <= MIN_ZOOM} onClick={onZoomOut}>
        <Minus {...ICON} />
      </Control>
      <Control
        label={`Zoom ${label}, reset to 100%`}
        title={`Reset to 100% (${command}0)`}
        onClick={onReset}
        className={styles.percent}
      >
        {label}
      </Control>
      <Control label="Zoom in" title="Zoom in" disabled={zoom >= MAX_ZOOM} onClick={onZoomIn}>
        <Plus {...ICON} />
      </Control>
      {onFit && (
        <>
          <span className={styles.divider} aria-hidden="true" />
          <Control label="Fit to content" title="Fit to content (⇧1)" onClick={onFit}>
            <Maximize {...ICON} />
          </Control>
        </>
      )}
      <span className={styles.visuallyHidden} role="status">
        Zoom {announced}
      </span>
    </div>
  );
}
