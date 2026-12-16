import { BoardDocError, type BoardObject, type InkColor, type NoteColor } from '@nook/shared';
import { Copy, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type * as Y from 'yjs';
import { commandKey } from '@/platform';
import { rovingTarget } from '@/tools/rovingFocus';
import { cachedObjectBounds } from './bounds';
import { worldToScreen, type Bounds, type Camera, type Size } from './camera';
import { runSelectionShortcut } from './selectionShortcuts';
import {
  FONT_SIZE_STEPS,
  hasFontSize,
  paletteFor,
  setColor,
  setFontSize,
  sharedColor,
  sharedFontSizeStep,
  type FontSizeStep,
} from './selectionStyle';
import { placeToolbar } from './toolbarPlacement';
import styles from './SelectionToolbar.module.css';

const ICON = { size: 18, strokeWidth: 1.75, 'aria-hidden': true } as const;

const COLOR_NAMES: Record<NoteColor | InkColor, string> = {
  butter: 'Butter',
  peach: 'Peach',
  sage: 'Sage',
  sky: 'Sky',
  ink: 'Ink',
  clay: 'Clay',
  blue: 'Blue',
};

/** Swatch fills from the design tokens (sage and blue inks are the participant green and blue). */
const SWATCH_FILLS: Record<string, string> = {
  'note-butter': 'var(--note-butter)',
  'note-peach': 'var(--note-peach)',
  'note-sage': 'var(--note-sage)',
  'note-sky': 'var(--note-sky)',
  'ink-ink': 'var(--ink)',
  'ink-clay': 'var(--clay)',
  'ink-sage': 'var(--participant-2)',
  'ink-blue': 'var(--participant-3)',
};

const SIZE_NAMES: Record<FontSizeStep, string> = { s: 'Small', m: 'Medium', l: 'Large' };

export interface SelectionToolbarProps {
  doc: Y.Doc;
  camera: Camera;
  /** The canvas element's size. */
  canvas: Size;
  /** The selected objects, as the doc holds them. */
  selected: readonly BoardObject[];
  select(ids: readonly string[]): void;
  onError(error: BoardDocError): void;
}

interface Item {
  key: string;
  label: string;
  title?: string;
  className: string | undefined;
  pressed?: boolean;
  expanded?: boolean;
  onClick(): void;
  content: ReactNode;
}

function screenBounds(objects: readonly BoardObject[], camera: Camera): Bounds {
  const world = objects.map(cachedObjectBounds);
  const min = worldToScreen(camera, {
    x: Math.min(...world.map((bounds) => bounds.minX)),
    y: Math.min(...world.map((bounds) => bounds.minY)),
  });
  const max = worldToScreen(camera, {
    x: Math.max(...world.map((bounds) => bounds.maxX)),
    y: Math.max(...world.map((bounds) => bounds.maxY)),
  });
  return { minX: min.x, minY: min.y, maxX: max.x, maxY: max.y };
}

function useSize(element: HTMLElement | null): Size | null {
  const [size, setSize] = useState<Size | null>(null);
  useEffect(() => {
    if (!element) return;
    const observer = new ResizeObserver(() => {
      setSize({ width: element.offsetWidth, height: element.offsetHeight });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return size;
}

/**
 * The floating toolbar over the selection (02-board-active.png): color swatches that
 * suit the selected objects, "Aa" font sizes for notes and text, duplicate and delete.
 * It follows the selection through pan and zoom and flips below it near the top. A
 * horizontal toolbar with one tab stop; arrow keys, Home and End move between items.
 * Remount it per selection, so the size picker starts closed.
 */
export function SelectionToolbar({
  doc,
  camera,
  canvas,
  selected,
  select,
  onError,
}: SelectionToolbarProps) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const size = useSize(element);
  const [sizesOpen, setSizesOpen] = useState(false);
  const [focusIndex, setFocusIndex] = useState(0);
  const sizeButton = useRef<HTMLButtonElement>(null);
  const ids = selected.map((object) => object.id);

  function run(change: () => void) {
    try {
      change();
    } catch (error) {
      if (!(error instanceof BoardDocError)) throw error;
      onError(error);
    }
  }

  const palette = paletteFor(selected);
  const color = sharedColor(selected);
  const sizable = hasFontSize(selected);
  const step = sharedFontSizeStep(selected);
  const command = commandKey();

  const styleItems: Item[] = sizesOpen
    ? FONT_SIZE_STEPS.map((option) => ({
        key: `size-${option}`,
        label: SIZE_NAMES[option],
        className: styles.size,
        pressed: option === step,
        onClick: () => {
          run(() => setFontSize(doc, ids, option));
          setSizesOpen(false);
          sizeButton.current?.focus();
        },
        content: option.toUpperCase(),
      }))
    : (palette?.colors ?? []).map((option: NoteColor | InkColor) => ({
        key: `color-${option}`,
        label: COLOR_NAMES[option],
        className: styles.swatchButton,
        pressed: option === color,
        onClick: () => run(() => setColor(doc, ids, option)),
        content: (
          <span
            className={
              palette?.kind === 'ink' ? `${styles.swatch} ${styles.inkSwatch}` : styles.swatch
            }
            style={{ background: SWATCH_FILLS[`${palette?.kind}-${option}`] }}
          />
        ),
      }));
  const actions: Item[] = [
    ...(sizable
      ? [
          {
            key: 'font-size',
            label: 'Font size',
            className: styles.button,
            expanded: sizesOpen,
            onClick: () => setSizesOpen((open) => !open),
            content: <span className={styles.aa}>Aa</span>,
          },
        ]
      : []),
    {
      key: 'duplicate',
      label: 'Duplicate',
      title: `Duplicate (${command}D)`,
      className: styles.button,
      onClick: () =>
        run(() => select(runSelectionShortcut(doc, selected, ids, { kind: 'duplicate' }))),
      content: <Copy {...ICON} />,
    },
    {
      key: 'delete',
      label: 'Delete',
      title: 'Delete (⌫)',
      className: styles.button,
      onClick: () =>
        run(() => select(runSelectionShortcut(doc, selected, ids, { kind: 'delete' }))),
      content: <Trash2 {...ICON} />,
    },
  ];
  const items = [...styleItems, ...actions];
  const tabStop = Math.min(focusIndex, items.length - 1);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && sizesOpen) {
      event.preventDefault();
      setSizesOpen(false);
      sizeButton.current?.focus();
      return;
    }
    const next = rovingTarget(event.key, tabStop, items.length);
    if (next === null) return;
    // Handled here, so the arrows move focus instead of nudging the selection.
    event.preventDefault();
    event.currentTarget.querySelectorAll('button')[next]?.focus();
  }

  const placement = size ? placeToolbar(screenBounds(selected, camera), size, canvas) : null;

  const renderItem = (item: Item, index: number) => (
    <button
      key={item.key}
      ref={item.key === 'font-size' ? sizeButton : undefined}
      type="button"
      className={item.className}
      aria-label={item.label}
      title={item.title ?? item.label}
      aria-pressed={item.pressed}
      aria-expanded={item.expanded}
      tabIndex={index === tabStop ? 0 : -1}
      onClick={item.onClick}
      onFocus={() => setFocusIndex(index)}
    >
      {item.content}
    </button>
  );

  return (
    <div
      ref={setElement}
      role="toolbar"
      aria-label="Selection"
      aria-orientation="horizontal"
      className={styles.toolbar}
      data-side={placement?.side}
      style={
        placement
          ? { transform: `translate(${placement.left}px, ${placement.top}px)` }
          : { visibility: 'hidden' }
      }
      onKeyDown={onKeyDown}
    >
      {styleItems.map(renderItem)}
      {styleItems.length > 0 && <span className={styles.divider} aria-hidden="true" />}
      {actions.map((item, index) => renderItem(item, styleItems.length + index))}
    </div>
  );
}
