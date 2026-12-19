import { HEARTBEAT_FRAME } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { MAX_BUFFERED_BYTES } from './gateway';
import { SocketOutbox, STEP1_ANSWERS_PER_MINUTE } from './outbox';

const MB = 1024 * 1024;

/**
 * A socket on a slow link: everything sent stays queued until `drain` hands some of it
 * to the kernel, the way ws reports `bufferedAmount`.
 */
class SlowSocket {
  bufferedAmount = 0;
  queue(bytes: number) {
    this.bufferedAmount += bytes;
  }
  drain(bytes: number) {
    this.bufferedAmount = Math.max(0, this.bufferedAmount - bytes);
  }
}

/** Sends through the outbox like the room does; returns false when it would close the socket. */
function sendStep2(outbox: SocketOutbox, ws: SlowSocket, bytes: number): boolean {
  if (!outbox.beginStep1(ws) || !outbox.sendStep2(ws, bytes)) return false;
  ws.queue(bytes);
  return true;
}
function send(outbox: SocketOutbox, ws: SlowSocket, bytes: number): boolean {
  if (!outbox.send(ws, bytes)) return false;
  ws.queue(bytes);
  return true;
}

const AWARENESS = 300;
const UPDATE = 2_000;

describe('SocketOutbox (#24)', () => {
  it.each([0, 3.9 * MB, 4.1 * MB, 20 * MB])(
    'keeps cursors, updates and heartbeats flowing while a %d-byte step 2 drains slowly',
    (size) => {
      const outbox = new SocketOutbox(MAX_BUFFERED_BYTES);
      const ws = new SlowSocket();
      expect(sendStep2(outbox, ws, Math.round(size))).toBe(true);
      // A minute of traffic at 10 Hz cursors, an update a second and a heartbeat every
      // 10 s, while the link only drains a little: the step 2 stays mostly queued.
      for (let tick = 0; tick < 600; tick++) {
        expect(send(outbox, ws, AWARENESS), `cursor ${tick}`).toBe(true);
        if (tick % 10 === 0) expect(send(outbox, ws, UPDATE), `update ${tick}`).toBe(true);
        if (tick % 100 === 0) {
          expect(send(outbox, ws, HEARTBEAT_FRAME.byteLength), `beat ${tick}`).toBe(true);
        }
        ws.drain(1_000);
      }
    },
  );

  it('closes a reader that stalls after its step 2 has drained, at the cap', () => {
    const outbox = new SocketOutbox(MAX_BUFFERED_BYTES);
    const ws = new SlowSocket();
    expect(sendStep2(outbox, ws, 20 * MB)).toBe(true);
    ws.drain(20 * MB);
    let sent = 0;
    while (send(outbox, ws, UPDATE)) sent += UPDATE;
    expect(sent).toBeLessThanOrEqual(MAX_BUFFERED_BYTES);
    expect(sent).toBeGreaterThan(MAX_BUFFERED_BYTES - UPDATE);
  });

  it('closes a reader that stalls mid-step 2 once it is the cap behind beyond it', () => {
    const outbox = new SocketOutbox(MAX_BUFFERED_BYTES);
    const ws = new SlowSocket();
    expect(sendStep2(outbox, ws, 20 * MB)).toBe(true);
    let sent = 0;
    while (send(outbox, ws, UPDATE)) sent += UPDATE;
    expect(sent).toBeLessThanOrEqual(MAX_BUFFERED_BYTES);
    expect(sent).toBeGreaterThan(MAX_BUFFERED_BYTES - UPDATE);
  });

  it('answers one step 1 at a time: not while the last answer is prepared or draining', () => {
    const outbox = new SocketOutbox(MAX_BUFFERED_BYTES);
    const ws = new SlowSocket();
    expect(outbox.beginStep1(ws)).toBe(true);
    expect(outbox.beginStep1(ws)).toBe(false);
    expect(outbox.sendStep2(ws, 10 * MB)).toBe(true);
    ws.queue(10 * MB);
    expect(outbox.beginStep1(ws)).toBe(false);
    ws.drain(9 * MB);
    expect(outbox.beginStep1(ws)).toBe(false);
    ws.drain(MB);
    expect(outbox.beginStep1(ws)).toBe(true);
    // A different socket isn't held up.
    expect(outbox.beginStep1(new SlowSocket())).toBe(true);
  });

  it(`answers at most ${STEP1_ANSWERS_PER_MINUTE} step 1s a minute after the first`, () => {
    let now = 0;
    const outbox = new SocketOutbox(MAX_BUFFERED_BYTES, () => now);
    const ws = new SlowSocket();
    const ask = () => sendStep2(outbox, ws, 100);
    const answered = () => {
      const ok = ask();
      ws.drain(100);
      return ok;
    };
    for (let i = 0; i <= STEP1_ANSWERS_PER_MINUTE; i++) expect(answered(), `ask ${i}`).toBe(true);
    expect(answered()).toBe(false);
    now += 60_000 / STEP1_ANSWERS_PER_MINUTE;
    expect(answered()).toBe(true);
    expect(answered()).toBe(false);
  });

  it('lets an abandoned answer free the socket for the next', () => {
    const outbox = new SocketOutbox(MAX_BUFFERED_BYTES);
    const ws = new SlowSocket();
    expect(outbox.beginStep1(ws)).toBe(true);
    outbox.abandonStep1(ws);
    expect(outbox.beginStep1(ws)).toBe(true);
  });

  it('knows a socket holds the board only once it was sent a step 2 (#175)', () => {
    const outbox = new SocketOutbox(MAX_BUFFERED_BYTES);
    const ws = new SlowSocket();
    expect(outbox.hasBoard(ws)).toBe(false);
    expect(outbox.beginStep1(ws)).toBe(true);
    outbox.abandonStep1(ws);
    expect(outbox.hasBoard(ws)).toBe(false);
    expect(sendStep2(outbox, ws, 100)).toBe(true);
    expect(outbox.hasBoard(ws)).toBe(true);
  });

  it(`takes catch-ups from the step 1 budget (#175): ${STEP1_ANSWERS_PER_MINUTE} after the first answer, then one per refill`, () => {
    let now = 0;
    const outbox = new SocketOutbox(MAX_BUFFERED_BYTES, () => now);
    const ws = new SlowSocket();
    expect(outbox.takeCatchUp(ws)).toBe(false);
    expect(sendStep2(outbox, ws, 100)).toBe(true);
    ws.drain(100);
    for (let i = 0; i < STEP1_ANSWERS_PER_MINUTE; i++) expect(outbox.takeCatchUp(ws)).toBe(true);
    expect(outbox.takeCatchUp(ws)).toBe(false);
    expect(outbox.beginStep1(ws)).toBe(false);
    now += 60_000 / STEP1_ANSWERS_PER_MINUTE;
    expect(outbox.takeCatchUp(ws)).toBe(true);
  });

  it('counts a catch-up as the step 2 in flight (#175)', () => {
    const outbox = new SocketOutbox(MAX_BUFFERED_BYTES);
    const ws = new SlowSocket();
    outbox.sendCatchUp(ws, 10 * MB);
    ws.queue(10 * MB);
    expect(outbox.step2InFlight(ws)).toBe(10 * MB);
    expect(send(outbox, ws, 4 * MB - 1)).toBe(true);
    expect(send(outbox, ws, 2)).toBe(false);
    ws.drain(10 * MB);
    expect(outbox.step2InFlight(ws)).toBe(0);
    expect(outbox.beginStep1(ws)).toBe(true);
  });
});
