import { describe, expect, it, vi } from 'vitest';
import { BrokenStorage, MemoryStorage } from '@/test/memoryStorage';
import { CHUNK_RELOAD_FLAG, loadChunk } from './chunkReload';

const missing = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));
const settled = async (promise: Promise<unknown>) => {
  const outcome = await Promise.race([
    promise.then(
      () => 'resolved',
      () => 'rejected',
    ),
    new Promise((resolve) => setTimeout(() => resolve('pending'), 10)),
  ]);
  return outcome;
};

describe('loadChunk', () => {
  it('returns the module and clears a leftover flag', async () => {
    const storage = new MemoryStorage();
    storage.setItem(CHUNK_RELOAD_FLAG, '1');
    const reload = vi.fn();
    await expect(loadChunk(() => Promise.resolve('board'), { storage, reload })).resolves.toBe(
      'board',
    );
    expect(storage.getItem(CHUNK_RELOAD_FLAG)).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads once when the chunk is missing, and waits for the reload', async () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();
    expect(await settled(loadChunk(missing, { storage, reload }))).toBe('pending');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(CHUNK_RELOAD_FLAG)).toBe('1');
  });

  it('rejects instead of reloading again after the reload, so it cannot loop', async () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();
    await settled(loadChunk(missing, { storage, reload }));
    await expect(loadChunk(missing, { storage, reload })).rejects.toThrow(TypeError);
    expect(reload).toHaveBeenCalledTimes(1);
    // A later manual reload gets one automatic retry again.
    expect(storage.getItem(CHUNK_RELOAD_FLAG)).toBeNull();
  });

  it('never reloads without working session storage', async () => {
    const reload = vi.fn();
    await expect(loadChunk(missing, { storage: new BrokenStorage(), reload })).rejects.toThrow(
      TypeError,
    );
    expect(reload).not.toHaveBeenCalled();
  });
});
