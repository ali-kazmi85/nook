import { ArrowRight, LockOpen } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { normalizeBoardName } from '@nook/shared';
import { resolveBoard } from '@/api/boards';
import { Button } from '@/components/Button';
import { TextInput } from '@/components/TextInput';
import { useToast } from '@/components/toaster';
import { boardPath, navigate } from '@/router';
import { loadDisplayName, saveDisplayName } from '@/session/displayName';
import {
  rateLimitMessage,
  SERVER_ERROR_MESSAGE,
  UNAVAILABLE_MESSAGE,
  validateJoinForm,
} from './validation';
import styles from './JoinForm.module.css';

const ICON = { size: 18, strokeWidth: 1.75 } as const;

export function JoinForm() {
  const toast = useToast();
  const [boardName, setBoardName] = useState('');
  const [displayName, setDisplayName] = useState(loadDisplayName);
  const [attempted, setAttempted] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const boardInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  const validation = validateJoinForm(boardName, displayName);
  const errors = attempted && !validation.ok ? validation.errors : {};
  const boardError = errors.boardName ?? serverError ?? undefined;
  const preview = normalizeBoardName(boardName);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setAttempted(true);
    if (!validation.ok) {
      (validation.errors.boardName ? boardInput : nameInput).current?.focus();
      return;
    }

    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    try {
      const result = await resolveBoard(validation.boardName, controller.signal);
      if (result.ok) {
        saveDisplayName(validation.displayName);
        navigate(boardPath(result.board.slug));
        return;
      }
      if (result.kind === 'invalid-name') {
        setServerError(result.message);
        boardInput.current?.focus();
      } else if (result.kind === 'rate-limited') {
        toast.show(rateLimitMessage(result.retryAfterSeconds), { tone: 'error' });
      } else if (result.kind === 'server-error') {
        toast.show(SERVER_ERROR_MESSAGE, { tone: 'error' });
      } else {
        toast.show(UNAVAILABLE_MESSAGE, { tone: 'error' });
      }
    } catch {
      return;
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <form className={styles.card} onSubmit={submit} noValidate aria-busy={pending}>
      <TextInput
        ref={boardInput}
        label="Board name"
        name="board"
        placeholder="Design sync"
        autoComplete="off"
        autoCapitalize="sentences"
        spellCheck={false}
        value={boardName}
        error={boardError}
        onChange={(e) => {
          setBoardName(e.target.value);
          setServerError(null);
        }}
        helper={
          <>
            Opens {window.location.host}/b/
            <strong>{preview.ok ? preview.slug : '…'}</strong>
          </>
        }
      />
      <TextInput
        ref={nameInput}
        label="Your name"
        name="display-name"
        placeholder="Ali"
        autoComplete="nickname"
        value={displayName}
        error={errors.displayName}
        onChange={(e) => setDisplayName(e.target.value)}
      />
      <Button
        type="submit"
        className={styles.submit}
        aria-disabled={pending || undefined}
        trailingIcon={<ArrowRight {...ICON} />}
      >
        {pending ? 'Opening the nook…' : 'Enter the nook'}
      </Button>
      <p className={styles.visuallyHidden} role="status">
        {pending ? 'Opening the board…' : ''}
      </p>
      <p className={styles.note}>
        <LockOpen {...ICON} className={styles.noteIcon} aria-hidden="true" />
        <span>
          New name, new board. Existing name, you join it. Anyone who knows the name can view and
          edit, so pick something hard to guess for private work.
        </span>
      </p>
    </form>
  );
}
