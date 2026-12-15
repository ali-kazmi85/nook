import { coreColors, type CoreColor, type NoteColor } from '@nook/shared';
import { ArrowRight, Link } from 'lucide-react';
import { useState } from 'react';
import { AvatarStack, type Participant } from '@/components/AvatarStack';
import { Button } from '@/components/Button';
import { StatusPill } from '@/components/StatusPill';
import { TextInput } from '@/components/TextInput';
import { Toast } from '@/components/Toast';
import styles from './StyleGuide.module.css';
import { ToastDemo } from './ToastDemo';

const CORE: { name: string; token: CoreColor; cssVar: string; outlined?: boolean }[] = [
  { name: 'Paper', token: 'paper', cssVar: '--paper', outlined: true },
  { name: 'Surface', token: 'surface', cssVar: '--surface', outlined: true },
  { name: 'Line', token: 'line', cssVar: '--line' },
  { name: 'Muted ink', token: 'mutedInk', cssVar: '--muted-ink' },
  { name: 'Ink', token: 'ink', cssVar: '--ink' },
  { name: 'Clay', token: 'clay', cssVar: '--clay' },
];

const NOTES: { name: string; token: NoteColor }[] = [
  { name: 'Butter', token: 'butter' },
  { name: 'Peach', token: 'peach' },
  { name: 'Sage', token: 'sage' },
  { name: 'Sky', token: 'sky' },
];

const PEOPLE = ['You', 'Sara', 'Omar', 'Lena', 'Kofi'];

const ROOM: Participant[] = [
  { id: 's', name: 'Sara', color: 'var(--participant-2)' },
  { id: 'o', name: 'Omar', color: 'var(--participant-3)' },
  { id: 'l', name: 'Lena', color: 'var(--participant-4)' },
  { id: 'a', name: 'Ali', color: 'var(--participant-1)' },
];

const ICON = { size: 18, strokeWidth: 1.75 } as const;

export function StyleGuide() {
  const [boardName, setBoardName] = useState('Design sync');
  const [toastVisible, setToastVisible] = useState(true);

  return (
    <main className={styles.page}>
      <p className={styles.eyebrow}>Nook style guide</p>
      <h1 className={styles.title}>Warm paper, soft ink, one clay accent.</h1>

      <section aria-labelledby="sg-core">
        <h2 id="sg-core" className={styles.heading}>
          Core palette
        </h2>
        <ul className={styles.swatches}>
          {CORE.map(({ name, token, cssVar, outlined }) => (
            <li key={token} className={styles.swatch}>
              <span
                className={outlined ? `${styles.chip} ${styles.outlined}` : styles.chip}
                style={{ background: `var(${cssVar})` }}
              />
              <span className={styles.swatchName}>{name}</span>
              <code className={styles.swatchHex}>{coreColors[token]}</code>
            </li>
          ))}
        </ul>
      </section>

      <div className={styles.split}>
        <div>
          <section aria-labelledby="sg-notes">
            <h2 id="sg-notes" className={styles.heading}>
              Sticky notes
            </h2>
            <ul className={styles.notes}>
              {NOTES.map(({ name, token }) => (
                <li
                  key={token}
                  className={styles.note}
                  style={{ background: `var(--note-${token})` }}
                >
                  {name}
                </li>
              ))}
            </ul>
          </section>

          <section aria-labelledby="sg-people">
            <h2 id="sg-people" className={styles.heading}>
              Participant colors
            </h2>
            <ul className={styles.tags}>
              {PEOPLE.map((name, i) => (
                <li
                  key={name}
                  className={styles.tag}
                  style={{ background: `var(--participant-${i + 1})` }}
                >
                  {name}
                </li>
              ))}
            </ul>
            <p className={styles.caption}>
              Deep, earthy tones so white name tags stay readable. Assigned per session, never
              stored with the board.
            </p>
          </section>
        </div>

        <section aria-labelledby="sg-type">
          <h2 id="sg-type" className={styles.heading}>
            Type
          </h2>
          <dl className={styles.typeCard}>
            <div className={styles.typeRow}>
              <dt className={styles.typeDisplay}>Display</dt>
              <dd className={styles.typeSpec}>Fraunces 500 · 40–60</dd>
            </div>
            <div className={styles.typeRow}>
              <dt className={styles.typeTitle}>Board title</dt>
              <dd className={styles.typeSpec}>Fraunces 500 · 19–34</dd>
            </div>
            <div className={styles.typeRow}>
              <dt className={styles.typeBody}>Body and notes</dt>
              <dd className={styles.typeSpec}>Inter 400 · 15–18</dd>
            </div>
            <div className={styles.typeRow}>
              <dt className={styles.typeLabel}>Labels and UI</dt>
              <dd className={styles.typeSpec}>Inter 600 · 12–14</dd>
            </div>
          </dl>
        </section>
      </div>

      <section aria-labelledby="sg-components">
        <h2 id="sg-components" className={styles.heading}>
          Components
        </h2>
        <div className={styles.card}>
          <Button variant="primary">Enter the nook</Button>
          <Button variant="dark">Export</Button>
          <Button variant="secondary">Copy link</Button>
          <TextInput
            className={styles.input}
            label="Board name"
            value={boardName}
            onChange={(e) => setBoardName(e.target.value)}
          />
          <div className={styles.pills}>
            <StatusPill status="live" />
            <StatusPill status="reconnecting" />
            <StatusPill status="offline" />
          </div>
        </div>
      </section>

      <section aria-labelledby="sg-variants">
        <h2 id="sg-variants" className={styles.heading}>
          Variants
        </h2>
        <div className={styles.card}>
          <Button variant="primary" trailingIcon={<ArrowRight {...ICON} />}>
            Enter the nook
          </Button>
          <Button variant="secondary" leadingIcon={<Link {...ICON} />}>
            Copy link
          </Button>
          <Button variant="primary" disabled>
            Disabled
          </Button>
          <TextInput
            className={styles.input}
            label="Board name with helper"
            defaultValue="Design sync"
            helper={
              <>
                Opens <strong>nook.app/b/design-sync</strong>
              </>
            }
          />
          <AvatarStack participants={ROOM} />
          <AvatarStack participants={ROOM.slice(3)} />
          {toastVisible ? (
            <Toast onDismiss={() => setToastVisible(false)}>Link copied</Toast>
          ) : (
            <Button variant="secondary" onClick={() => setToastVisible(true)}>
              Show toast
            </Button>
          )}
          <Toast tone="error">Too many boards created. Try again in a minute.</Toast>
        </div>
      </section>

      <ToastDemo />
    </main>
  );
}
