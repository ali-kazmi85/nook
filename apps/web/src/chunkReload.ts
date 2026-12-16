/** Set while a reload for a missing chunk is in flight, so it happens at most once. */
export const CHUNK_RELOAD_FLAG = 'nook:chunk-reload';

export interface ChunkReloadEnv {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  reload(): void;
}

function browserEnv(): ChunkReloadEnv {
  return { storage: sessionStorage, reload: () => window.location.reload() };
}

/**
 * Loads a lazy chunk. Production deploys replace the hashed chunks, so a tab opened
 * before a deploy may ask for one that no longer exists. The first failure reloads
 * the page once (fresh HTML, current chunks); a second one rejects, for the error
 * boundary to show. Without working session storage there is no automatic reload,
 * since it could not be kept from looping.
 */
export function loadChunk<T>(load: () => Promise<T>, env: ChunkReloadEnv = browserEnv()) {
  return load().then(
    (module) => {
      try {
        env.storage.removeItem(CHUNK_RELOAD_FLAG);
      } catch {
        // Storage is unavailable; there is no flag to clear.
      }
      return module;
    },
    (error: unknown) => {
      try {
        if (env.storage.getItem(CHUNK_RELOAD_FLAG) === null) {
          env.storage.setItem(CHUNK_RELOAD_FLAG, '1');
          env.reload();
          return new Promise<T>(() => {});
        }
        env.storage.removeItem(CHUNK_RELOAD_FLAG);
      } catch {
        // Storage is unavailable: fall through to the error boundary.
      }
      throw error;
    },
  );
}
