import type { ConnectionStatus } from '@nook/shared';
import { Link, LockOpen } from 'lucide-react';
import type * as Y from 'yjs';
import { AvatarCount } from '@/components/AvatarCount';
import { AvatarStack, type Participant } from '@/components/AvatarStack';
import { Button } from '@/components/Button';
import { Logo } from '@/components/Logo';
import { StatusDot, StatusPill } from '@/components/StatusPill';
import { ExportMenu } from './ExportMenu';
import { useCopyBoardLink } from './useCopyBoardLink';
import styles from './BoardTopBar.module.css';

const ICON = { size: 18, strokeWidth: 1.75 } as const;

export interface BoardTopBarProps {
  slug: string;
  title: string;
  /** The connection status, when the board syncs (RT-10). */
  status?: ConnectionStatus | null;
  participants: readonly Participant[];
  /** The board's doc, which exports read. */
  doc: Y.Doc;
  /** Whether the board is open, so it can be exported. */
  exportable: boolean;
  /** Hands keyboard focus to the board (a press outside the Export menu, #78). */
  onFocusBoard?: () => void;
}

/** The board's top bar (02-board-active.png): brand, title, sharing, presence, export. */
export function BoardTopBar({
  slug,
  title,
  status,
  participants,
  doc,
  exportable,
  onFocusBoard,
}: BoardTopBarProps) {
  const copyLink = useCopyBoardLink(slug);

  return (
    <header className={styles.bar}>
      <div className={styles.start}>
        <a className={styles.brand} href="/">
          <Logo className={styles.logo} />
          <span className={styles.wordmark}>nook</span>
        </a>
        <span className={styles.divider} aria-hidden="true" />
        <h1 className={styles.title} title={title}>
          {title}
        </h1>
        {status && <StatusDot status={status} className={styles.phoneStatus} />}
        {participants.length > 0 && (
          <AvatarCount participants={participants} className={styles.phoneCount} />
        )}
        <Button
          variant="secondary"
          className={styles.copy}
          leadingIcon={<Link {...ICON} size={16} />}
          onClick={copyLink}
        >
          Copy link
        </Button>
        <p className={styles.access}>
          <LockOpen {...ICON} size={15} aria-hidden="true" />
          Open to anyone with the name
        </p>
      </div>
      <div className={styles.end}>
        {status && <StatusPill status={status} />}
        {participants.length > 0 && <AvatarStack participants={participants} />}
        <ExportMenu
          doc={doc}
          slug={slug}
          disabled={!exportable}
          className={styles.export}
          onFocusBoard={onFocusBoard}
        />
      </div>
    </header>
  );
}
