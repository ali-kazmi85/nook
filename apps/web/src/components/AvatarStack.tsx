import { initialFor, presenceLabel } from './presence';
import styles from './AvatarStack.module.css';

export interface Participant {
  id: string;
  name: string;
  color: string;
}

export interface AvatarStackProps {
  participants: readonly Participant[];
  maxVisible?: number;
}

export function AvatarStack({ participants, maxVisible = 5 }: AvatarStackProps) {
  const visible = participants.slice(0, maxVisible);
  const overflow = participants.length - visible.length;
  const label = presenceLabel(participants.length);
  const names = participants.map((p) => p.name).join(', ');

  return (
    <div className={styles.stack} role="group" aria-label={`${label}: ${names}`}>
      <ul className={styles.avatars} aria-hidden="true">
        {visible.map((p) => (
          <li key={p.id} className={styles.avatar} style={{ background: p.color }} title={p.name}>
            {initialFor(p.name)}
          </li>
        ))}
        {overflow > 0 && <li className={`${styles.avatar} ${styles.overflow}`}>+{overflow}</li>}
      </ul>
      <span className={styles.label} aria-hidden="true">
        {label}
      </span>
    </div>
  );
}
