import { useRef } from 'react';
import { Button } from '@/components/Button';
import { useToast } from '@/components/toaster';
import styles from './StyleGuide.module.css';

export function ToastDemo() {
  const toast = useToast();
  const count = useRef(0);

  return (
    <section aria-labelledby="sg-toasts">
      <h2 id="sg-toasts" className={styles.heading}>
        Toast queue
      </h2>
      <div className={styles.card}>
        <Button
          variant="secondary"
          onClick={() => {
            count.current += 1;
            toast.show(`Queued toast ${count.current}`);
          }}
        >
          Queue toast
        </Button>
        <Button variant="secondary" onClick={() => toast.show('Link copied to clipboard')}>
          Repeat toast
        </Button>
        <Button
          variant="secondary"
          onClick={() => toast.show('Could not reach the server.', { tone: 'error' })}
        >
          Queue error
        </Button>
        <Button
          variant="secondary"
          onClick={() => toast.show('This board is read-only.', { duration: null })}
        >
          Queue sticky toast
        </Button>
      </div>
    </section>
  );
}
