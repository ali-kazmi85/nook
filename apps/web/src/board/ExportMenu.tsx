import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type * as Y from 'yjs';
import { Button } from '@/components/Button';
import { useToast } from '@/components/toaster';
import { useBoardIsEmpty } from '@/canvas/useYObjects';
import { rovingTarget } from '@/tools/rovingFocus';
import type { ExportFormat } from '@/export/exportBoard';
import { focusBoardFromPointer } from './useBoardFocus';
import styles from './ExportMenu.module.css';

const ICON = { size: 16, strokeWidth: 1.75 } as const;
const EMPTY_NOTE = 'Nothing to export yet: the board is empty.';
/** Waits for the next paint, or 100 ms where there is none (a hidden tab draws no frames). */
const PAINT_TIMEOUT_MS = 100;

function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve));
    setTimeout(resolve, PAINT_TIMEOUT_MS);
  });
}

export interface ExportMenuProps {
  doc: Y.Doc;
  slug: string;
  /** The board isn't open (yet): no exporting. */
  disabled: boolean;
  className?: string | undefined;
  /** Hands focus to the board when a press outside closes the menu (#78). */
  onFocusBoard?: (() => void) | undefined;
}

/**
 * The top bar's "Export ▾" menu (PRD 4.6): the whole board as a PNG or an SVG, and
 * whether the PNG leaves the paper background out. On an empty board the two formats
 * are disabled, with a note saying why. The export code loads on first use.
 */
export function ExportMenu({ doc, slug, disabled, className, onFocusBoard }: ExportMenuProps) {
  const [open, setOpen] = useState(false);
  const [transparent, setTransparent] = useState(false);
  const [busy, setBusy] = useState(false);
  // Set at once, unlike `busy`, so a second click in the same frame can't start another.
  const running = useRef(false);
  const empty = useBoardIsEmpty(doc);
  const toast = useToast();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<Element | null>(null);
  const menuId = useId();
  const noteId = useId();
  const unavailable = empty || busy;

  const items = () => [
    ...(menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []),
  ];

  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    // A press anywhere outside closes the menu and gives the keys to the board, not
    // back to the trigger: the press may land on a button that doesn't take focus.
    const onPointerDown = (event: PointerEvent) => {
      if (root.current?.contains(event.target as Node)) return;
      setOpen(false);
      onFocusBoard?.();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, onFocusBoard]);

  /** Opens the menu, noting where focus was: the trigger from the keyboard, the board after a click. */
  function openMenu() {
    returnFocus.current = document.activeElement;
    setOpen(true);
  }

  /**
   * Closes the menu, handing focus back to where it was before it opened when `refocus`.
   * After a click (`byPointer`), the board gets it back as from any other click.
   */
  function close(refocus: boolean, byPointer = false) {
    setOpen(false);
    if (!refocus) return;
    const before = returnFocus.current;
    if (!(before instanceof HTMLElement && before.isConnected)) trigger.current?.focus();
    else if (byPointer && before.matches('[data-board-surface]')) focusBoardFromPointer(before);
    else before.focus();
  }

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === 'Tab') {
      close(false);
      return;
    }
    const list = items();
    const current = list.indexOf(document.activeElement as HTMLElement);
    const next = rovingTarget(event.key, current, list.length);
    if (next === null) return;
    event.preventDefault();
    list[next]?.focus();
  }

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'ArrowDown' || disabled || busy) return;
    event.preventDefault();
    openMenu();
  }

  async function choose(format: ExportFormat, byPointer: boolean) {
    if (empty || running.current) return;
    running.current = true;
    close(true, byPointer);
    setBusy(true);
    try {
      // Drawing a big board holds the main thread: show "Exporting…" before it starts.
      await nextPaint();
      const { exportBoard } = await import('@/export/exportBoard');
      const done = await exportBoard(doc, slug, format, {
        transparent: format === 'png' && transparent,
      });
      if (!done) toast.show(EMPTY_NOTE);
    } catch {
      toast.show(`Couldn’t export the board as ${format.toUpperCase()}. Try again.`, {
        tone: 'error',
      });
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <div ref={root} className={`${styles.root} ${className ?? ''}`}>
      <Button
        ref={trigger}
        variant="dark"
        className={styles.trigger}
        trailingIcon={<ChevronDown {...ICON} />}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-busy={busy || undefined}
        aria-disabled={busy || undefined}
        onClick={(event) => {
          if (busy) return;
          if (open) close(true, event.detail > 0);
          else openMenu();
        }}
        onKeyDown={onTriggerKeyDown}
      >
        {busy ? 'Exporting…' : 'Export'}
      </Button>
      {open && (
        <div className={styles.popup}>
          <div
            ref={menu}
            id={menuId}
            role="menu"
            aria-label="Export"
            aria-describedby={empty ? noteId : undefined}
            className={styles.menu}
            onKeyDown={onMenuKeyDown}
          >
            {(['png', 'svg'] as const).map((format) => (
              <button
                key={format}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={styles.item}
                aria-disabled={unavailable || undefined}
                onClick={(event) => void choose(format, event.detail > 0)}
              >
                {format.toUpperCase()} (whole board)
              </button>
            ))}
            <div role="separator" className={styles.separator} />
            <button
              type="button"
              role="menuitemcheckbox"
              tabIndex={-1}
              aria-checked={transparent}
              className={styles.item}
              onClick={() => setTransparent((was) => !was)}
            >
              <span className={styles.check} aria-hidden="true">
                {transparent && <Check {...ICON} size={14} />}
              </span>
              Transparent PNG background
            </button>
          </div>
          {empty && (
            <p id={noteId} className={styles.note}>
              {EMPTY_NOTE}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
