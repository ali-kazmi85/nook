import { validateDisplayName } from '@nook/shared';
import { ArrowRight } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { TextInput } from '@/components/TextInput';
import { DISPLAY_NAME_MESSAGES } from '@/messages';
import { loadDisplayName } from '@/session/displayName';
import styles from './JoinCard.module.css';

export interface JoinCardProps {
  title: string;
  /** `byPointer`: the button was clicked or tapped, not pressed from the keyboard. */
  onJoin: (displayName: string, byPointer: boolean) => void;
}

/**
 * Asks for a display name before entering a board opened by link (ADR client
 * architecture). Prefills the last name used on this device.
 */
export function JoinCard({ title, onJoin }: JoinCardProps) {
  const [name, setName] = useState(loadDisplayName);
  const [attempted, setAttempted] = useState(false);
  const validation = validateDisplayName(name);
  const error = attempted && !validation.ok ? DISPLAY_NAME_MESSAGES[validation.reason] : undefined;
  // Whether the submit came from a click or tap: keyboard ones (Enter in the field,
  // Enter or Space on the button) click the button with no click count.
  const byPointer = useRef(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAttempted(true);
    if (validation.ok) onJoin(validation.name, byPointer.current);
  }

  return (
    <div
      className={styles.card}
      role="dialog"
      aria-modal="true"
      aria-labelledby="join-eyebrow join-title"
      aria-describedby="join-text"
    >
      <div className={styles.heading}>
        <p id="join-eyebrow" className={styles.eyebrow}>
          You’re joining
        </p>
        <h1 id="join-title" className={styles.title}>
          {title}
        </h1>
      </div>
      <p id="join-text" className={styles.text}>
        Pick the name others will see next to your cursor.
      </p>
      <form className={styles.form} onSubmit={submit} noValidate>
        <TextInput
          label="Your name"
          name="display-name"
          placeholder="Ali"
          autoComplete="nickname"
          autoFocus
          value={name}
          error={error}
          onChange={(e) => setName(e.target.value)}
        />
        <Button
          type="submit"
          className={styles.submit}
          trailingIcon={<ArrowRight size={18} strokeWidth={1.75} />}
          onClick={(event) => {
            byPointer.current = event.detail > 0;
          }}
        >
          Enter the nook
        </Button>
      </form>
    </div>
  );
}
