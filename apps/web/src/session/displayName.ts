import { validateDisplayName } from '@nook/shared';

/**
 * The participant's display name (ADR-007). The current tab keeps it in sessionStorage;
 * localStorage holds the last one used, as the default for next time. Storage can be
 * unavailable (privacy modes), so every access tolerates failure.
 */
export const DISPLAY_NAME_KEY = 'nook:display-name';

export interface DisplayNameStores {
  session: Storage | undefined;
  local: Storage | undefined;
}

function browserStores(): DisplayNameStores {
  const get = (name: 'sessionStorage' | 'localStorage') => {
    try {
      return window[name];
    } catch {
      return undefined;
    }
  };
  return { session: get('sessionStorage'), local: get('localStorage') };
}

function read(store: Storage | undefined): string | null {
  try {
    return store?.getItem(DISPLAY_NAME_KEY) ?? null;
  } catch {
    return null;
  }
}

function write(store: Storage | undefined, name: string): void {
  try {
    store?.setItem(DISPLAY_NAME_KEY, name);
  } catch {
    // Quota or privacy mode: the name just isn't remembered.
  }
}

/** The name to prefill: this tab's name, else the last one used on this device. */
export function loadDisplayName(stores: DisplayNameStores = browserStores()): string {
  return read(stores.session) ?? read(stores.local) ?? '';
}

/**
 * This tab's name, or '' when the participant hasn't joined in this tab yet. The
 * name is published to everyone as stored, so a stored value that isn't a valid,
 * sanitized display name (edited by hand, or from an older build) counts as no name,
 * and the join card asks again.
 */
export function loadSessionDisplayName(stores: DisplayNameStores = browserStores()): string {
  const stored = read(stores.session) ?? '';
  const result = validateDisplayName(stored);
  return result.ok && result.name === stored ? stored : '';
}

/** Stores the name for this tab and as the default for next time. */
export function saveDisplayName(name: string, stores: DisplayNameStores = browserStores()): void {
  write(stores.session, name);
  write(stores.local, name);
}
