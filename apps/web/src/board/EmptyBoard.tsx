import {
  MousePointer2,
  Pencil,
  Plus,
  Square,
  StickyNote,
  UserPlus,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@/components/Button';
import { toolById, type ToolId } from '@/tools/tools';
import { useCopyBoardLink } from './useCopyBoardLink';
import styles from './EmptyBoard.module.css';

const ICON = { size: 18, strokeWidth: 1.75, 'aria-hidden': true } as const;

interface QuickAction {
  tool: ToolId;
  label: string;
  Icon: LucideIcon;
  tint: string | undefined;
}

const ACTIONS: readonly QuickAction[] = [
  { tool: 'sticky', label: 'Sticky note', Icon: StickyNote, tint: styles.butter },
  { tool: 'pen', label: 'Draw', Icon: Pencil, tint: styles.peach },
  { tool: 'rectangle', label: 'Shape', Icon: Square, tint: styles.sage },
];

export interface EmptyBoardProps {
  slug: string;
  /** The board's name as people would type it. */
  title: string;
  onToolChange(tool: ToolId): void;
}

/**
 * The empty board (04-board-empty.png): what to do first, and how to bring others in.
 * It sits on the canvas, so pointer events on anything but its buttons reach the
 * active tool (a double-click on the heading drops a note there).
 */
export function EmptyBoard({ slug, title, onToolChange }: EmptyBoardProps) {
  const copyLink = useCopyBoardLink(slug);

  return (
    <section className={styles.empty} aria-labelledby="empty-board-title">
      <div className={styles.content}>
        <div className={styles.illustration} aria-hidden="true">
          <span className={styles.outline} />
          <span className={styles.note}>
            <Plus size={36} strokeWidth={2.25} className={styles.plus} />
          </span>
          <MousePointer2 size={28} strokeWidth={1.5} className={styles.pointer} />
        </div>
        <h2 id="empty-board-title" className={styles.title}>
          A fresh nook.
        </h2>
        <p className={styles.subcopy}>
          Pick a tool to start, or double-click anywhere to drop a sticky note.{' '}
          <span className={styles.line}>Everything saves as you go.</span>
        </p>
        <div className={styles.actions}>
          {ACTIONS.map(({ tool, label, Icon, tint }) => {
            const { shortcut } = toolById(tool);
            return (
              <button
                key={tool}
                type="button"
                className={styles.action}
                aria-keyshortcuts={shortcut}
                onClick={() => onToolChange(tool)}
              >
                <span className={`${styles.tile} ${tint ?? ''}`}>
                  <Icon {...ICON} />
                </span>
                <span className={styles.label}>{label}</span>
                <kbd className={styles.kbd} aria-hidden="true">
                  {shortcut}
                </kbd>
              </button>
            );
          })}
        </div>
        <div className={styles.invite}>
          <span className={styles.avatar}>
            <UserPlus {...ICON} />
          </span>
          <p className={styles.inviteText}>
            Bring people in: share the link, or tell them to type <strong>{title}</strong> on Nook.
          </p>
          <Button variant="secondary" className={styles.copy} onClick={copyLink}>
            Copy link
          </Button>
        </div>
      </div>
    </section>
  );
}
