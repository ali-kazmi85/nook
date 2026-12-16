import {
  Eraser,
  Hand,
  MousePointer2,
  MoveUpRight,
  Pencil,
  Redo2,
  Square,
  StickyNote,
  Type,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { commandKey } from '@/platform';
import { rovingTarget } from './rovingFocus';
import { TOOLS, type ToolId } from './tools';
import styles from './ToolRail.module.css';

const ICONS: Record<ToolId, LucideIcon> = {
  select: MousePointer2,
  hand: Hand,
  pen: Pencil,
  eraser: Eraser,
  text: Type,
  sticky: StickyNote,
  rectangle: Square,
  arrow: MoveUpRight,
};

const ICON = { size: 18, strokeWidth: 1.75, 'aria-hidden': true } as const;

export interface ToolRailProps {
  tool: ToolId;
  onToolChange(tool: ToolId): void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo(): void;
  onRedo(): void;
}

interface RailButtonProps {
  label: string;
  shortcut: string;
  /** For `aria-keyshortcuts`, once the shortcut works. */
  keyshortcuts?: string;
  Icon: LucideIcon;
  pressed?: boolean;
  disabled?: boolean;
  /** The single tab stop of the roving tabindex. */
  focusable: boolean;
  onClick?: () => void;
  onFocus(): void;
}

/** `aria-disabled` keeps disabled items focusable, so arrow keys can still reach them. */
function RailButton(props: RailButtonProps) {
  const { label, shortcut, keyshortcuts, Icon, pressed, disabled, focusable, onClick, onFocus } =
    props;
  return (
    <button
      type="button"
      className={styles.button}
      aria-label={label}
      aria-pressed={pressed}
      aria-keyshortcuts={keyshortcuts}
      aria-disabled={disabled || undefined}
      tabIndex={focusable ? 0 : -1}
      onClick={disabled ? undefined : onClick}
      onFocus={onFocus}
    >
      <Icon {...ICON} />
      <span className={styles.tooltip} aria-hidden="true">
        {label} <kbd className={styles.kbd}>{shortcut}</kbd>
      </span>
    </button>
  );
}

function isClipped(item: HTMLElement, scroller: HTMLElement): boolean {
  const itemBox = item.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  return itemBox.top < box.top || itemBox.bottom > box.bottom;
}

/**
 * The left tool rail (02-board-active.png): the tools, a divider, then undo and redo.
 * A vertical toolbar with one tab stop; arrow keys, Home and End move between items.
 */
export function ToolRail({ tool, onToolChange, canUndo, canRedo, onUndo, onRedo }: ToolRailProps) {
  const [focusIndex, setFocusIndex] = useState(() => TOOLS.findIndex(({ id }) => id === tool));
  const command = commandKey();
  const railRef = useRef<HTMLDivElement>(null);

  // In the scroll fallback, a tool picked by shortcut may be scrolled out of the rail.
  useEffect(() => {
    const element = railRef.current;
    if (!element || element.scrollHeight <= element.clientHeight) return;
    const active = element.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (active && isClipped(active, element)) active.scrollIntoView({ block: 'nearest' });
  }, [tool]);
  const itemCount = TOOLS.length + 2;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = rovingTarget(event.key, focusIndex, itemCount);
    if (next === null) return;
    event.preventDefault();
    event.currentTarget.querySelectorAll('button')[next]?.focus();
  }

  const itemProps = (index: number) => ({
    focusable: index === focusIndex,
    onFocus: () => setFocusIndex(index),
  });

  return (
    <div
      ref={railRef}
      role="toolbar"
      aria-label="Tools"
      aria-orientation="vertical"
      className={styles.rail}
      data-canvas-obstacle
      onKeyDown={onKeyDown}
    >
      {TOOLS.map(({ id, label, shortcut }, index) => (
        <RailButton
          key={id}
          label={label}
          shortcut={shortcut}
          keyshortcuts={shortcut}
          Icon={ICONS[id]}
          pressed={id === tool}
          onClick={() => onToolChange(id)}
          {...itemProps(index)}
        />
      ))}
      <span className={styles.divider} aria-hidden="true" />
      <RailButton
        label="Undo"
        shortcut={`${command}Z`}
        keyshortcuts="Meta+Z Control+Z"
        Icon={Undo2}
        disabled={!canUndo}
        onClick={onUndo}
        {...itemProps(TOOLS.length)}
      />
      <RailButton
        label="Redo"
        shortcut={`⇧${command}Z`}
        keyshortcuts="Shift+Meta+Z Shift+Control+Z Meta+Y Control+Y"
        Icon={Redo2}
        disabled={!canRedo}
        onClick={onRedo}
        {...itemProps(TOOLS.length + 1)}
      />
    </div>
  );
}
