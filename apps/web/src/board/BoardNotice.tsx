import type { ReactNode } from 'react';
import styles from './BoardNotice.module.css';

export interface BoardNoticeProps {
  title: string;
  children: ReactNode;
  actions: ReactNode;
}

/** A card centered on the canvas for board states that replace its content. */
export function BoardNotice({ title, children, actions }: BoardNoticeProps) {
  return (
    <section className={styles.notice} aria-labelledby="board-notice-title">
      <h2 id="board-notice-title" className={styles.title}>
        {title}
      </h2>
      <div className={styles.text}>{children}</div>
      <div className={styles.actions}>{actions}</div>
    </section>
  );
}
