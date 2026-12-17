import { Users } from 'lucide-react';
import type { Participant } from './AvatarStack';
import { presenceLabel } from './presence';
import styles from './AvatarCount.module.css';

export interface AvatarCountProps {
  participants: readonly Participant[];
  className?: string | undefined;
}

/**
 * The avatar stack shrunk to a count, for phones (#62): how many are here, with the
 * stack's "N here" / "Just you so far" as its label and the names as its tooltip.
 */
export function AvatarCount({ participants, className }: AvatarCountProps) {
  const label = presenceLabel(participants.length);
  return (
    <span
      role="img"
      aria-label={label}
      title={participants.map((p) => p.name).join(', ')}
      className={`${styles.count} ${className ?? ''}`}
    >
      <Users size={14} strokeWidth={2} aria-hidden="true" />
      <span aria-hidden="true">{participants.length}</span>
    </span>
  );
}
