import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { addNote, noteTexts } from '../test/board';
import { awarenessFrame, updateFrame } from './protocol';
import {
  BoardPeers,
  decodeControlFrame,
  HELLO_FRAME,
  HelloReplies,
  instanceIdSchema,
  MissedUpdates,
  RELOAD_FRAME,
  welcomeFrame,
} from './peers';

const LONG = 60_000;

describe('bus control frames', () => {
  it('round-trips hello, reload and welcome, with and without presence', () => {
    expect(decodeControlFrame(HELLO_FRAME)).toEqual({ type: 'hello' });
    expect(decodeControlFrame(RELOAD_FRAME)).toEqual({ type: 'reload' });
    expect(decodeControlFrame(welcomeFrame('inst-2', null))).toEqual({
      type: 'welcome',
      to: 'inst-2',
      awareness: null,
    });
    const welcome = decodeControlFrame(welcomeFrame('inst-2', Uint8Array.of(1, 2, 3)));
    expect(welcome?.type === 'welcome' && [...(welcome.awareness ?? [])]).toEqual([1, 2, 3]);
  });

  /** A welcome as any client of Redis could publish it, with any addressee. */
  function rawWelcome(to: string, awareness = new Uint8Array()): Uint8Array {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0x71);
    encoding.writeVarString(encoder, to);
    encoding.writeVarUint8Array(encoder, awareness);
    return encoding.toUint8Array(encoder);
  }

  it('accepts only instance ids as a welcome addressee (#98)', () => {
    for (const to of ['a', 'inst-2', 'f3dca0f1', 'host.local:1', 'x'.repeat(64)]) {
      expect(instanceIdSchema.safeParse(to).success, to).toBe(true);
      expect(decodeControlFrame(rawWelcome(to))).toEqual({ type: 'welcome', to, awareness: null });
    }
    for (const to of [
      '',
      ' ',
      '   ',
      'x'.repeat(65),
      'a b',
      'ünï',
      'a;rm',
      '$(x)',
      'a\nb',
      '`a`',
      "a'b",
    ]) {
      expect(instanceIdSchema.safeParse(to).success, to).toBe(false);
      expect(decodeControlFrame(rawWelcome(to)), to).toBeNull();
    }
  });

  it('refuses a truncated welcome', () => {
    const whole = rawWelcome('inst-2', Uint8Array.of(1, 2, 3));
    for (let length = 1; length < whole.length; length += 1) {
      expect(decodeControlFrame(whole.subarray(0, length)), `${length} bytes`).toBeNull();
    }
  });

  it('does not mistake client frames or garbage for control frames', () => {
    expect(decodeControlFrame(updateFrame(Uint8Array.of(0, 0)))).toBeNull();
    expect(decodeControlFrame(awarenessFrame(Uint8Array.of(0)))).toBeNull();
    expect(decodeControlFrame(Uint8Array.of(0x71, 200))).toBeNull();
    expect(decodeControlFrame(new Uint8Array())).toBeNull();
  });
});

describe('BoardPeers', () => {
  it('assumes peers until a PUBLISH reaches only this instance, then skips', async () => {
    const changes: [boolean, number | null][] = [];
    const peers = new BoardPeers(LONG, (alone, receivers) => changes.push([alone, receivers]));
    expect(peers.alone).toBe(false);
    expect(peers.skip()).toBe(false);

    await peers.publish(async () => 1);

    expect(peers.alone).toBe(true);
    expect(peers.skip()).toBe(true);
    expect(changes).toEqual([[true, 1]]);
    peers.seen();
    expect(changes).toEqual([
      [true, 1],
      [false, null],
    ]);
  });

  it('publishes again once another instance shows up', async () => {
    const peers = new BoardPeers(LONG);
    await peers.publish(async () => 1);

    peers.seen();

    expect(peers.alone).toBe(false);
    expect(peers.skip()).toBe(false);
  });

  it('becomes alone again when a PUBLISH stops reaching anyone else', async () => {
    const peers = new BoardPeers(LONG);
    await peers.publish(async () => 2);
    expect(peers.alone).toBe(false);

    await peers.publish(async () => 1);

    expect(peers.alone).toBe(true);
  });

  it('ignores a receiver count that predates a newcomer', async () => {
    const peers = new BoardPeers(LONG);
    let reply: (receivers: number) => void = () => undefined;
    const inFlight = peers.publish(() => new Promise((resolve) => (reply = resolve)));

    peers.seen();
    reply(1);
    await inFlight;

    expect(peers.alone).toBe(false);
  });

  it('still publishes one probe per interval while alone', async () => {
    const peers = new BoardPeers(0);
    await peers.publish(async () => 1);

    expect(peers.alone).toBe(true);
    expect(peers.skip()).toBe(false);
  });

  it('announces without waiting when nobody else received the hello', async () => {
    const peers = new BoardPeers(LONG);

    await peers.announce(async () => 1, LONG);

    expect(peers.alone).toBe(true);
  });

  it('waits for a welcome from every other receiver of the hello', async () => {
    const peers = new BoardPeers(LONG);
    let done = false;
    const announced = peers.announce(async () => 3, LONG).then(() => (done = true));
    await Promise.resolve();

    peers.welcomed('b');
    await Promise.resolve();
    expect(done).toBe(false);
    peers.welcomed('c');
    await announced;

    expect(peers.alone).toBe(false);
  });

  it('counts welcomes that arrive before the hello PUBLISH resolves', async () => {
    const peers = new BoardPeers(LONG);

    await peers.announce(async () => {
      peers.welcomed('b');
      return 2;
    }, LONG);

    expect(peers.alone).toBe(false);
  });

  it('stops waiting after the timeout, or when closed', async () => {
    const timedOut = new BoardPeers(LONG);
    await timedOut.announce(async () => 2, 10);
    expect(timedOut.alone).toBe(false);

    const closed = new BoardPeers(LONG);
    const announced = closed.announce(async () => 2, LONG);
    await Promise.resolve();
    closed.close();
    await announced;
  });

  it('does not wait at all when closed before the hello PUBLISH resolves', async () => {
    const peers = new BoardPeers(LONG);
    let reply: (receivers: number) => void = () => undefined;
    const announced = peers.announce(() => new Promise((resolve) => (reply = resolve)), LONG);

    peers.close();
    reply(2);

    await announced;
  });
});

describe('BoardPeers welcomes (#98)', () => {
  it('counts a repeated welcome from one instance once', async () => {
    const peers = new BoardPeers(LONG);
    let done = false;
    const announced = peers.announce(async () => 3, LONG).then(() => (done = true));
    await Promise.resolve();

    peers.welcomed('b');
    peers.welcomed('b');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);
    peers.welcomed('c');
    await announced;
  });

  it('counts a repeat that arrived before the hello PUBLISH resolved once too', async () => {
    const peers = new BoardPeers(LONG);
    let done = false;
    const announced = peers
      .announce(async () => {
        peers.welcomed('b');
        peers.welcomed('b');
        return 3;
      }, LONG)
      .then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);
    peers.welcomed('c');
    await announced;
  });
});

describe('HelloReplies (#98)', () => {
  afterEach(() => vi.useRealTimers());

  it('answers each newcomer at once, then at most once per interval with one trailing reply', () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const replies = new HelloReplies(250, (to) => sent.push(to));

    replies.hello('x');
    replies.hello('y');
    expect(sent).toEqual(['x', 'y']);
    for (let n = 0; n < 50; n += 1) replies.hello('x');
    expect(sent).toEqual(['x', 'y']);
    vi.advanceTimersByTime(249);
    expect(sent).toEqual(['x', 'y']);
    vi.advanceTimersByTime(1);
    expect(sent).toEqual(['x', 'y', 'x']);
    vi.advanceTimersByTime(1_000);
    expect(sent).toEqual(['x', 'y', 'x']);
    replies.hello('x');
    expect(sent).toEqual(['x', 'y', 'x', 'x']);
  });

  it('bounds a sustained burst of hellos to about one welcome per interval', () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const replies = new HelloReplies(250, (to) => sent.push(to));
    for (let ms = 0; ms < 10_000; ms += 10) {
      replies.hello('churn');
      vi.advanceTimersByTime(10);
    }
    expect(sent.length).toBeLessThanOrEqual(10_000 / 250 + 1);
    expect(sent.length).toBeGreaterThanOrEqual(10_000 / 250 - 1);
  });

  it('answers no hello once closed, and schedules nothing', () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const replies = new HelloReplies(250, (to) => sent.push(to));
    replies.hello('x');
    replies.close();
    replies.hello('y');
    replies.hello('x');
    vi.advanceTimersByTime(1_000);
    expect(sent).toEqual(['x']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends no trailing welcome once closed', () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const replies = new HelloReplies(250, (to) => sent.push(to));
    replies.hello('x');
    replies.hello('x');
    replies.close();
    vi.advanceTimersByTime(1_000);
    expect(sent).toEqual(['x']);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('MissedUpdates', () => {
  /** A doc whose updates are captured, like the ones a room stores. */
  function capturing() {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on('update', (update: Uint8Array) => updates.push(update));
    return { doc, updates };
  }

  it('has nothing to send when nothing was skipped', () => {
    expect(new MissedUpdates().take(new Y.Doc())).toBeNull();
  });

  it('sends what was skipped, not what peers already got, then forgets it', () => {
    const { doc, updates } = capturing();
    const peer = new Y.Doc();
    addNote(doc, 'published');
    for (const update of updates.splice(0)) Y.applyUpdate(peer, update);
    const skipped = new MissedUpdates();
    addNote(doc, 'skipped one');
    addNote(doc, 'skipped two');
    for (const update of updates.splice(0)) skipped.note(update);

    const catchUp = skipped.take(doc)?.update;

    expect(catchUp).toBeDefined();
    Y.applyUpdate(peer, catchUp ?? new Uint8Array());
    expect(noteTexts(peer)).toEqual(['published', 'skipped one', 'skipped two']);
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, catchUp ?? new Uint8Array());
    expect(noteTexts(fresh)).not.toContain('published');
    expect(skipped.pending).toBe(false);
    expect(skipped.take(doc)).toBeNull();
  });

  it('remembers a catch-up again when it could not be published', () => {
    const { doc, updates } = capturing();
    const skipped = new MissedUpdates();
    addNote(doc, 'first try failed');
    for (const update of updates.splice(0)) skipped.note(update);
    skipped.take(doc)?.restore();
    expect(skipped.pending).toBe(true);

    const peer = new Y.Doc();
    Y.applyUpdate(peer, skipped.take(doc)?.update ?? new Uint8Array());

    expect(noteTexts(peer)).toEqual(['first try failed']);
  });

  it('carries a skipped deletion', () => {
    const { doc, updates } = capturing();
    const peer = new Y.Doc();
    addNote(doc, 'doomed');
    for (const update of updates.splice(0)) Y.applyUpdate(peer, update);
    const skipped = new MissedUpdates();
    doc.getMap('objects').clear();
    for (const update of updates.splice(0)) skipped.note(update);

    Y.applyUpdate(peer, skipped.take(doc)?.update ?? new Uint8Array());

    expect(noteTexts(peer)).toEqual([]);
  });
});
