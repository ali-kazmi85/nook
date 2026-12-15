import styles from './Logo.module.css';

/** The nook mark: a clay house with a dot. Decorative; pair it with the wordmark. */
export function Logo({ className }: { className?: string | undefined }) {
  return (
    <svg
      className={[styles.logo, className].filter(Boolean).join(' ')}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path className={styles.house} d="M12 2.5 22 10v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V10Z" />
      <circle className={styles.dot} cx="12" cy="14" r="2.5" />
    </svg>
  );
}
