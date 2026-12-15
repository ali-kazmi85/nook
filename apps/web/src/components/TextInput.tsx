import { useId, type ComponentProps, type ReactNode } from 'react';
import styles from './TextInput.module.css';

export interface TextInputProps extends Omit<ComponentProps<'input'>, 'id'> {
  label: ReactNode;
  helper?: ReactNode;
}

export function TextInput({ label, helper, className, type = 'text', ...rest }: TextInputProps) {
  const id = useId();
  const helperId = `${id}-helper`;
  return (
    <div className={[styles.field, className].filter(Boolean).join(' ')}>
      <label className={styles.label} htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        type={type}
        className={styles.input}
        aria-describedby={helper ? helperId : undefined}
        {...rest}
      />
      {helper && (
        <p id={helperId} className={styles.helper}>
          {helper}
        </p>
      )}
    </div>
  );
}
