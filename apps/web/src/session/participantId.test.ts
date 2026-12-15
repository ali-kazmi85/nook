import { describe, expect, it } from 'vitest';
import { BrokenStorage, MemoryStorage } from '@/test/memoryStorage';
import { PARTICIPANT_ID_KEY, participantId } from './participantId';

describe('participantId', () => {
  it('creates a nanoid once and keeps it for the session', () => {
    const session = new MemoryStorage();
    const id = participantId(session);

    expect(id).toMatch(/^[\w-]{21}$/);
    expect(session.getItem(PARTICIPANT_ID_KEY)).toBe(id);
    expect(participantId(session)).toBe(id);
  });

  it('gives separate sessions separate ids', () => {
    expect(participantId(new MemoryStorage())).not.toBe(participantId(new MemoryStorage()));
  });

  it('replaces a malformed stored value', () => {
    const session = new MemoryStorage();
    session.setItem(PARTICIPANT_ID_KEY, 'not an id');

    const id = participantId(session);
    expect(id).toMatch(/^[\w-]{21}$/);
    expect(session.getItem(PARTICIPANT_ID_KEY)).toBe(id);
  });

  it('still returns an id when storage fails or is missing', () => {
    expect(participantId(new BrokenStorage())).toMatch(/^[\w-]{21}$/);
    expect(participantId(undefined)).toMatch(/^[\w-]{21}$/);
  });
});
