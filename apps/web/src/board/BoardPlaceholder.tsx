import { loadDisplayName } from '@/session/displayName';
import styles from './BoardPlaceholder.module.css';

/** Stand-in for the board view until #8 lands: confirms where the landing form led. */
export function BoardPlaceholder({ slug }: { slug: string }) {
  const name = loadDisplayName();
  return (
    <main className={styles.page}>
      <h1 className={styles.title}>{slug}</h1>
      <p className={styles.text}>
        {name ? `You're here as ${name}. ` : ''}The board view is on its way.
      </p>
      <a href="/">Back to the landing page</a>
    </main>
  );
}
