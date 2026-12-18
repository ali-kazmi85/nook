import {
  BoardDocError,
  setShapeKind,
  type BoardObject,
  type InkColor,
  type NoteColor,
} from '@nook/shared';
import { Circle, Copy, MoveRight, Trash2 } from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import type * as Y from 'yjs';
import { focusBoardFromPointer } from '@/board/useBoardFocus';
import { historyFor } from '@/history/undoHistory';
import { commandKey } from '@/platform';
import { rovingTarget } from '@/tools/rovingFocus';
import { cachedObjectBounds } from './bounds';
import { isBoardKeyTarget } from './gestures';
import { INK_CSS } from './inkCss';
import { worldToScreen, type Bounds, type Camera, type Size } from './camera';
import { runSelectionShortcut } from './selectionShortcuts';
import {
  arrowheadState,
  canDash,
  dashedState,
  ellipseState,
  FONT_SIZE_STEPS,
  hasFontSize,
  isArrowSelection,
  isShapeSelection,
  paletteFor,
  setColor,
  setDashed,
  setEndArrowhead,
  setFontSize,
  sharedColor,
  sharedFontSizeStep,
  type FontSizeStep,
  type Palette,
  type ToggleState,
} from './selectionStyle';
import { placeToolbar } from './toolbarPlacement';
import styles from './SelectionToolbar.module.css';

const ICON = { size: 18, strokeWidth: 1.75, 'aria-hidden': true } as const;

/** A dashed stroke, for the dashed toggle (lucide has no plain dashed line). */
function DashedIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M3 12h18"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeDasharray="3 4"
        fill="none"
      />
    </svg>
  );
}

const COLOR_NAMES: Record<NoteColor | InkColor, string> = {
  butter: 'Butter',
  peach: 'Peach',
  sage: 'Sage',
  sky: 'Sky',
  ink: 'Ink',
  clay: 'Clay',
  blue: 'Blue',
};

/** Note swatch fills from the design tokens. */
const NOTE_FILLS: Record<NoteColor, string> = {
  butter: 'var(--note-butter)',
  peach: 'var(--note-peach)',
  sage: 'var(--note-sage)',
  sky: 'var(--note-sky)',
};

interface Swatch {
  color: NoteColor | InkColor;
  fill: string;
}

function swatchesFor(palette: Palette | null): Swatch[] {
  if (!palette) return [];
  return palette.kind === 'note'
    ? palette.colors.map((color) => ({ color, fill: NOTE_FILLS[color] }))
    : palette.colors.map((color) => ({ color, fill: INK_CSS[color] }));
}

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
  pressed?: ToggleState;
  expanded?: boolean;
  onClick(event: MouseEvent<HTMLButtonElement>): void;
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

/**
 * Bounds of the controls floating over the board (`data-canvas-obstacle`, the tool rail),
 * relative to the toolbar's positioning parent. Measured when they first lay out and
 * whenever the board or one of them resizes.
 */
function useObstacles(element: HTMLElement | null): readonly Bounds[] {
  const [obstacles, setObstacles] = useState<readonly Bounds[]>([]);
  useEffect(() => {
    const board = element?.closest('main');
    if (!element || !board) return;
    const elements = () => [...board.querySelectorAll('[data-canvas-obstacle]')];
    const measure = () => {
      const parent = element.offsetParent;
      if (!parent) return;
      const origin = parent.getBoundingClientRect();
      const found = elements().map((obstacle) => {
        const rect = obstacle.getBoundingClientRect();
        return {
          minX: rect.left - origin.left,
          minY: rect.top - origin.top,
          maxX: rect.right - origin.left,
          maxY: rect.bottom - origin.top,
        };
      });
      setObstacles(found);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(board);
    for (const obstacle of elements()) observer.observe(obstacle);
    return () => observer.disconnect();
  }, [element]);
  return obstacles;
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
 * suit the selected objects, "Aa" font sizes for notes and text, the ellipse, dashed and
 * arrowhead switches for shapes and arrows (T16), duplicate and delete.
 * It follows the selection through pan and zoom, flips below it near the top and keeps
 * clear of the tool rail. A horizontal toolbar with one tab stop; arrow keys, Home and
 * End move between items.
 * It stays mounted while the selection changes, so focus survives a duplicate.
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
  const obstacles = useObstacles(element);
  const [sizesOpen, setSizesOpen] = useState(false);
  /** The item holding the toolbar's one tab stop, by key: indices shift as the sizes open. */
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const sizeButton = useRef<HTMLButtonElement>(null);
  const ids = selected.map((object) => object.id);
  // A new selection starts with the sizes closed.
  const selectionKey = ids.join(' ');
  const [sizesFor, setSizesFor] = useState(selectionKey);
  if (sizesFor !== selectionKey) {
    setSizesFor(selectionKey);
    setSizesOpen(false);
  }

  // Sizes opened with a click leave focus on the board: Escape there closes them too.
  // A press outside closes them, and gives the keys to the board if the toolbar had
  // them: the press may land on a button that doesn't take focus.
  useEffect(() => {
    if (!sizesOpen) return;
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!isBoardKeyTarget(event.target)) return;
      event.preventDefault();
      setSizesOpen(false);
    }
    function onPointerDown(event: PointerEvent) {
      if (!element || element.contains(event.target as Node)) return;
      setSizesOpen(false);
      if (element.contains(document.activeElement)) focusBoardFromPointer(element.closest('main'));
    }
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [sizesOpen, element]);

  /** Each toolbar change is its own undo step. */
  function run(change: () => void) {
    try {
      historyFor(doc).step(change);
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

  /** An on/off switch for the whole selection; from mixed, it turns everything on. */
  function toggle(
    key: string,
    label: string,
    state: ToggleState,
    set: (on: boolean) => void,
    content: ReactNode,
  ): Item {
    return {
      key,
      label,
      className: styles.button,
      pressed: state,
      onClick: () => run(() => set(state !== true)),
      content,
    };
  }

  const toggles: Item[] = [
    ...(isShapeSelection(selected)
      ? [
          toggle(
            'ellipse',
            'Ellipse',
            ellipseState(selected),
            (on) => setShapeKind(doc, ids, on ? 'ellipse' : 'rect'),
            <Circle {...ICON} />,
          ),
        ]
      : []),
    ...(canDash(selected)
      ? [
          toggle(
            'dashed',
            'Dashed',
            dashedState(selected),
            (on) => setDashed(doc, ids, on),
            <DashedIcon />,
          ),
        ]
      : []),
    ...(isArrowSelection(selected)
      ? [
          toggle(
            'arrowhead',
            'Arrowhead',
            arrowheadState(selected),
            (on) => setEndArrowhead(doc, ids, on),
            <MoveRight {...ICON} />,
          ),
        ]
      : []),
  ];

  const styleItems: Item[] = sizesOpen
    ? FONT_SIZE_STEPS.map((option) => ({
        key: `size-${option}`,
        label: SIZE_NAMES[option],
        className: styles.size,
        pressed: option === step,
        onClick: () => {
          run(() => setFontSize(doc, ids, option));
          setSizesOpen(false);
          // From the keyboard, focus goes back to Aa; a click leaves it where it was.
          if (element?.contains(document.activeElement)) sizeButton.current?.focus();
        },
        content: option.toUpperCase(),
      }))
    : swatchesFor(palette).map(({ color: option, fill }) => ({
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
            style={{ background: fill }}
          />
        ),
      }));
  const actions: Item[] = [
    ...toggles,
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
      onClick: (event) => {
        // The toolbar goes with the selection: hand the keyboard back to the board.
        const board = element?.contains(document.activeElement) ? element.closest('main') : null;
        run(() => select(runSelectionShortcut(doc, selected, ids, { kind: 'delete' })));
        if (event.detail > 0) focusBoardFromPointer(board);
        else board?.focus({ preventScroll: true });
      },
      content: <Trash2 {...ICON} />,
    },
  ];
  const items = [...styleItems, ...actions];
  const tabStop = Math.max(
    0,
    items.findIndex((item) => item.key === focusKey),
  );

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && sizesOpen) {
      event.preventDefault();
      setSizesOpen(false);
      sizeButton.current?.focus();
      return;
    }
    const buttons = [...event.currentTarget.querySelectorAll('button')];
    const current = buttons.indexOf(event.target as HTMLButtonElement);
    const next = rovingTarget(event.key, current === -1 ? tabStop : current, buttons.length);
    if (next === null) return;
    // Handled here, so the arrows move focus instead of nudging the selection.
    event.preventDefault();
    buttons[next]?.focus();
  }

  const placement = size
    ? placeToolbar(screenBounds(selected, camera), size, canvas, obstacles)
    : null;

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
      onFocus={() => setFocusKey(item.key)}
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
