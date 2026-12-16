import { describe, expect, it, vi } from 'vitest';
import { BoardDocSession, type DocAttachment } from './boardDocSession';

const flush = () => new Promise((resolve) => setTimeout(resolve));

describe('BoardDocSession', () => {
  it('attaches on subscribe and destroys the doc and attachment together', async () => {
    const attachment: DocAttachment = { destroy: vi.fn() };
    const session = new BoardDocSession(async () => attachment);
    const doc = session.getSnapshot();
    const close = session.subscribe(() => undefined);
    await flush();
    close();
    expect(attachment.destroy).toHaveBeenCalledOnce();
    expect(doc.isDestroyed).toBe(true);
  });

  it('opens a fresh doc when subscribed again after a close (StrictMode)', async () => {
    const session = new BoardDocSession(async () => null);
    const first = session.getSnapshot();
    session.subscribe(() => undefined)();
    const onChange = vi.fn();
    const close = session.subscribe(onChange);
    const second = session.getSnapshot();
    expect(second).not.toBe(first);
    expect(second.isDestroyed).toBe(false);
    expect(onChange).toHaveBeenCalledOnce();
    close();
  });

  it('destroys an attachment that arrives after the board closed', async () => {
    const attachment: DocAttachment = { destroy: vi.fn() };
    let resolve: (value: DocAttachment) => void = () => undefined;
    const session = new BoardDocSession(() => new Promise((r) => (resolve = r)));
    session.subscribe(() => undefined)();
    resolve(attachment);
    await flush();
    expect(attachment.destroy).toHaveBeenCalledOnce();
  });

  it('keeps working in memory when attaching fails', async () => {
    const session = new BoardDocSession(() => Promise.reject(new Error('quota')));
    const close = session.subscribe(() => undefined);
    await flush();
    session.getSnapshot().getMap('objects').set('a', 1);
    expect(session.getSnapshot().getMap('objects').get('a')).toBe(1);
    close();
  });
});
