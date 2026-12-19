import { MAX_TEXT_LENGTH } from '@nook/shared';
import { addNotes } from '@nook/shared/test-fixtures';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { applySent, FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { SyncProvider } from './syncProvider';

// A splitter that fails, as a bug in it would.
vi.mock('@nook/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nook/shared')>()),
  splitDocUpdate: () => {
    throw new Error('split failed');
  },
  splitStateAsUpdate: () => {
    throw new Error('split failed');
  },
}));

describe('SyncProvider when splitting fails', () => {
  const sockets: FakeSocket[] = [];
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const provider = new SyncProvider({
    url: 'ws://nook.test/api/sync/retro',
    doc,
    awareness,
    environment: new FakeEnvironment(),
    onReset: () => undefined,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
  });

  afterEach(() => {
    provider.destroy();
    awareness.destroy();
  });

  it('sends the change whole, and neither the edit nor the handshake throws', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    addNotes(doc, new Array<number>(110).fill(MAX_TEXT_LENGTH));
    const server = new Y.Doc();
    const socket = sockets[0];
    if (!socket) throw new Error('no socket');
    socket.open();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));

    expect(() => addNotes(doc, new Array<number>(110).fill(MAX_TEXT_LENGTH))).not.toThrow();

    expect(socket.closedWith).toBeNull();
    applySent(socket, server);
    expect(Y.encodeStateVector(server)).toEqual(Y.encodeStateVector(doc));
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});
