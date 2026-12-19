import { addNotes } from '@nook/shared/test-fixtures';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { applySent, FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { SyncProvider } from './syncProvider';

// A diff that fails, as a bug in it would.
vi.mock('./serverLacks', () => ({
  lackedBy: () => {
    throw new Error('diff failed');
  },
}));

describe('SyncProvider when diffing against the gateway state fails', () => {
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

  it('sends the change whole, logs it, and the edit does not throw', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = new Y.Doc();
    const socket = sockets[0];
    if (!socket) throw new Error('no socket');
    socket.open();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));

    expect(() => addNotes(doc, [40])).not.toThrow();

    expect(socket.updates()).toBe(1);
    applySent(socket, server);
    expect(Y.encodeStateVector(server)).toEqual(Y.encodeStateVector(doc));
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
