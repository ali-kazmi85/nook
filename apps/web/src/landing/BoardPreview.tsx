import type { CSSProperties } from 'react';
import styles from './BoardPreview.module.css';

const PEOPLE = [
  { initial: 'S', color: 'var(--participant-2)' },
  { initial: 'O', color: 'var(--participant-3)' },
  { initial: 'A', color: 'var(--participant-1)' },
];

function Cursor({
  name,
  color,
  className,
}: {
  name: string;
  color: string;
  className: string | undefined;
}) {
  return (
    <div
      className={[styles.cursor, className].join(' ')}
      style={{ '--who': color } as CSSProperties}
    >
      <svg className={styles.pointer} viewBox="0 0 12 12">
        <path d="M1 1 L11 4.5 L6.5 6.5 L4.5 11 Z" />
      </svg>
      <span className={styles.tag}>{name}</span>
    </div>
  );
}

/** Static illustration of a live board (01-landing.png). Decorative, described as one image. */
export function BoardPreview() {
  return (
    <div
      className={styles.board}
      role="img"
      aria-label="A shared board: two sticky notes, a Landing to Board diagram, and the cursors of Omar and Sara, with 3 people here now."
    >
      <div className={`${styles.note} ${styles.butter}`}>Ship the landing by Friday</div>
      <div className={`${styles.note} ${styles.sage}`}>Cursors make it feel like a room</div>
      <Cursor name="Omar" color="var(--participant-3)" className={styles.omar} />

      <div className={`${styles.shape} ${styles.landing}`}>Landing</div>
      <div className={`${styles.shape} ${styles.target}`}>Board</div>
      <svg className={styles.ink} viewBox="0 0 616 550" preserveAspectRatio="none">
        <path className={styles.arrow} d="M197 322 C 240 304, 290 304, 330 320" />
        <path className={styles.arrow} d="M318 310 L332 320 L318 329" />
        <path
          className={styles.circle}
          d="M352 290 C 400 280, 470 286, 474 316 C 478 346, 410 360, 356 352 C 330 348, 336 300, 372 290"
        />
      </svg>

      <Cursor name="Sara" color="var(--participant-2)" className={styles.sara} />

      <div className={styles.presence}>
        <span className={styles.avatars}>
          {PEOPLE.map((p) => (
            <span key={p.initial} className={styles.avatar} style={{ background: p.color }}>
              {p.initial}
            </span>
          ))}
        </span>
        3 here now
      </div>
    </div>
  );
}
