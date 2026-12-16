import { describe, expect, it } from 'vitest';
import { awarenessFrame, updateFrame } from './protocol';
import { BoardPeers, decodeControlFrame, HELLO_FRAME, welcomeFrame } from './peers';

const LONG = 60_000;

describe('bus control frames', () => {
  it('round-trips hello and welcome, with and without presence', () => {
    expect(decodeControlFrame(HELLO_FRAME)).toEqual({ type: 'hello' });
    expect(decodeControlFrame(welcomeFrame('inst-2', null))).toEqual({
      type: 'welcome',
      to: 'inst-2',
      awareness: null,
    });
    const welcome = decodeControlFrame(welcomeFrame('inst-2', Uint8Array.of(1, 2, 3)));
    expect(welcome?.type === 'welcome' && [...(welcome.awareness ?? [])]).toEqual([1, 2, 3]);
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
    const changes: boolean[] = [];
    const peers = new BoardPeers(LONG, (alone) => changes.push(alone));
    expect(peers.alone).toBe(false);
    expect(peers.skip()).toBe(false);

    await peers.publish(async () => 1);

    expect(peers.alone).toBe(true);
    expect(peers.skip()).toBe(true);
    expect(changes).toEqual([true]);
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

    peers.welcomed();
    await Promise.resolve();
    expect(done).toBe(false);
    peers.welcomed();
    await announced;

    expect(peers.alone).toBe(false);
  });

  it('counts welcomes that arrive before the hello PUBLISH resolves', async () => {
    const peers = new BoardPeers(LONG);

    await peers.announce(async () => {
      peers.welcomed();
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
