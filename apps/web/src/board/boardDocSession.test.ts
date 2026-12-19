import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { BoardDocSession, type AttachToDoc, type DocAttachment } from './boardDocSession';

const flush = () => new Promise((resolve) => setTimeout(resolve));

describe('BoardDocSession', () => {
  it('attaches on subscribe and destroys the doc and attachment together', async () => {
    const attachment: DocAttachment = { destroy: vi.fn() };
    const session = new BoardDocSession(async () => attachment);
    const { doc, awareness } = session.getSnapshot();
    const awarenessDestroyed = vi.fn();
    awareness.on('destroy', awarenessDestroyed);
    const close = session.subscribe(() => undefined);
    await flush();
    close();
    expect(attachment.destroy).toHaveBeenCalledOnce();
    expect(doc.isDestroyed).toBe(true);
    expect(awarenessDestroyed).toHaveBeenCalled();
  });

  it('starts no awareness timer for a session that is never read (StrictMode)', () => {
    vi.useFakeTimers();
    try {
      new BoardDocSession(async () => null);
      expect(vi.getTimerCount()).toBe(0);
      const session = new BoardDocSession(async () => null);
      session.getSnapshot();
      expect(vi.getTimerCount()).toBe(1);
      session.subscribe(() => undefined)();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the doc an Awareness of its own', () => {
    const session = new BoardDocSession(async () => null);
    const close = session.subscribe(() => undefined);
    const { doc, awareness } = session.getSnapshot();
    expect(awareness.doc).toBe(doc);
    expect(awareness.clientID).toBe(doc.clientID);
    close();
  });

  it('opens a fresh doc when subscribed again after a close (StrictMode)', async () => {
    const session = new BoardDocSession(async () => null);
    const first = session.getSnapshot();
    session.subscribe(() => undefined)();
    const onChange = vi.fn();
    const close = session.subscribe(onChange);
    const second = session.getSnapshot();
    expect(second.doc).not.toBe(first.doc);
    expect(second.awareness).not.toBe(first.awareness);
    expect(second.doc.isDestroyed).toBe(false);
    expect(onChange).toHaveBeenCalledOnce();
    close();
  });

  it('destroys an attachment that arrives after the board closed', async () => {
    const attachment: DocAttachment = { destroy: vi.fn() };
    let resolve: (value: DocAttachment) => void = () => undefined;
    const session = new BoardDocSession<DocAttachment>(() => new Promise((r) => (resolve = r)));
    session.subscribe(() => undefined)();
    resolve(attachment);
    await flush();
    expect(attachment.destroy).toHaveBeenCalledOnce();
  });

  it('keeps working in memory when attaching fails', async () => {
    const session = new BoardDocSession(() => Promise.reject(new Error('quota')));
    const close = session.subscribe(() => undefined);
    await flush();
    session.getSnapshot().doc.getMap('objects').set('a', 1);
    expect(session.getSnapshot().doc.getMap('objects').get('a')).toBe(1);
    close();
  });

  describe('replacing the doc (issue 148)', () => {
    it('destroys the old doc, awareness and attachment, and attaches the new doc to replace', async () => {
      const attachments: DocAttachment[] = [];
      const attach = vi.fn<AttachToDoc<DocAttachment>>(async () => {
        const attachment = { destroy: vi.fn() };
        attachments.push(attachment);
        return attachment;
      });
      const session = new BoardDocSession(attach);
      const onChange = vi.fn();
      const close = session.subscribe(onChange);
      await flush();
      const old = session.getSnapshot();
      const oldAwarenessDestroyed = vi.fn();
      old.awareness.on('destroy', oldAwarenessDestroyed);

      const fresh = new Y.Doc();
      session.replace(fresh);
      const next = session.getSnapshot();
      expect(next.doc).toBe(fresh);
      expect(next.awareness.doc).toBe(fresh);
      expect(next.awareness.clientID).toBe(fresh.clientID);
      expect(old.doc.isDestroyed).toBe(true);
      expect(oldAwarenessDestroyed).toHaveBeenCalled();
      expect(attachments[0]?.destroy).toHaveBeenCalledOnce();
      expect(attach.mock.calls).toEqual([
        [old.doc, undefined],
        [fresh, { previous: attachments[0] }],
      ]);
      expect(attach.mock.calls[1]?.[1]?.previous).toBe(attachments[0]);
      expect(onChange).toHaveBeenCalledOnce();

      await flush();
      close();
      expect(fresh.isDestroyed).toBe(true);
      expect(attachments[1]?.destroy).toHaveBeenCalledOnce();
    });

    it('replaces with no previous attachment when the old one never attached', () => {
      const attach = vi.fn<AttachToDoc<DocAttachment>>(() => new Promise(() => undefined));
      const session = new BoardDocSession(attach);
      const close = session.subscribe(() => undefined);
      const fresh = new Y.Doc();
      session.replace(fresh);
      expect(attach.mock.calls[1]).toEqual([fresh, { previous: null }]);
      close();
    });

    it('hands on the predecessor of an attachment that is still pending, or failed', async () => {
      const first: DocAttachment = { destroy: vi.fn() };
      const attach = vi
        .fn<AttachToDoc<DocAttachment>>()
        .mockResolvedValueOnce(first)
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockResolvedValueOnce(null)
        .mockResolvedValue(null);
      const session = new BoardDocSession(attach);
      const close = session.subscribe(() => undefined);
      await flush();
      session.replace(new Y.Doc());
      // The second attach never opens (blocked): the third still replaces the first.
      session.replace(new Y.Doc());
      expect(attach.mock.calls[2]?.[1]?.previous).toBe(first);
      // The third fails: the fourth still replaces the first.
      await flush();
      session.replace(new Y.Doc());
      expect(attach.mock.calls[3]?.[1]?.previous).toBe(first);
      close();
    });

    it('destroys a doc handed over after the board closed', () => {
      const attach = vi.fn(async () => null);
      const session = new BoardDocSession(attach);
      session.subscribe(() => undefined)();
      const fresh = new Y.Doc();
      session.replace(fresh);
      expect(fresh.isDestroyed).toBe(true);
      expect(attach).toHaveBeenCalledOnce();
    });
  });
});
