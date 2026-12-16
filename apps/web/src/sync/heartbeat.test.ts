import { SyncMessage } from '@nook/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEAD_SOCKET_CLOSE_CODE,
  HEARTBEAT_FRAME,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  startHeartbeat,
  type HeartbeatSocket,
} from './heartbeat';

class FakeSocket extends EventTarget implements HeartbeatSocket {
  readyState = 1;
  sent: Uint8Array[] = [];
  closedWith: { code: number | undefined; reason: string | undefined } | null = null;

  send(data: Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    // A dead connection never completes the closing handshake, so no `close` event.
    this.closedWith = { code, reason };
    this.readyState = 2;
  }

  receive(): void {
    this.dispatchEvent(new MessageEvent('message', { data: new ArrayBuffer(1) }));
  }

  serverClose(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

describe('startHeartbeat', () => {
  let socket: FakeSocket;
  let onDead: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    socket = new FakeSocket();
    onDead = vi.fn<() => void>();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the ADR-003 timings and the single-byte heartbeat frame', () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(10_000);
    expect(HEARTBEAT_TIMEOUT_MS).toBe(25_000);
    expect(HEARTBEAT_FRAME).toEqual(Uint8Array.of(SyncMessage.heartbeat));
  });

  it('sends a heartbeat every 10 s', () => {
    startHeartbeat(socket, { onDead });

    vi.advanceTimersByTime(9_999);
    expect(socket.sent).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(socket.sent).toEqual([HEARTBEAT_FRAME]);
    socket.receive();
    vi.advanceTimersByTime(10_000);
    expect(socket.sent).toEqual([HEARTBEAT_FRAME, HEARTBEAT_FRAME]);
  });

  it('stays alive while replies keep arriving', () => {
    startHeartbeat(socket, { onDead });

    for (let i = 0; i < 30; i++) {
      vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
      socket.receive();
    }

    expect(onDead).not.toHaveBeenCalled();
    expect(socket.closedWith).toBeNull();
  });

  it('counts any inbound frame as a sign of life, not just heartbeat replies', () => {
    startHeartbeat(socket, { onDead });

    for (let elapsed = 0; elapsed < 120_000; elapsed += 5_000) {
      vi.advanceTimersByTime(5_000);
      socket.receive();
    }

    expect(onDead).not.toHaveBeenCalled();
  });

  it('closes the socket and reports it dead after 25 s of silence', () => {
    startHeartbeat(socket, { onDead });

    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS - 1);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onDead).toHaveBeenCalledOnce();
    expect(socket.closedWith).toEqual({
      code: DEAD_SOCKET_CLOSE_CODE,
      reason: 'heartbeat timeout',
    });
  });

  it('measures the 25 s from the last frame received', () => {
    startHeartbeat(socket, { onDead });
    vi.advanceTimersByTime(19_000);
    socket.receive();

    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS - 1);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('stops sending once the socket is declared dead', () => {
    startHeartbeat(socket, { onDead });
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);
    const sent = socket.sent.length;
    socket.readyState = 1;

    vi.advanceTimersByTime(60_000);

    expect(socket.sent).toHaveLength(sent);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('does not take a throttled tab for a dead socket before a heartbeat could be answered', () => {
    // A background tab: the browser fires the 10 s interval only once a minute.
    const fakeSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementationOnce((beat) =>
      fakeSetInterval(beat, 60_000),
    );
    startHeartbeat(socket, { onDead });

    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000 - HEARTBEAT_TIMEOUT_MS);
    expect(socket.sent).toEqual([HEARTBEAT_FRAME]);
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS - HEARTBEAT_INTERVAL_MS - 1);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('gives every late heartbeat in a throttled tab its full chance to be answered', () => {
    const fakeSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementationOnce((beat) =>
      fakeSetInterval(beat, 60_000),
    );
    startHeartbeat(socket, { onDead });
    vi.advanceTimersByTime(60_000);
    socket.receive();

    vi.advanceTimersByTime(60_000 + HEARTBEAT_TIMEOUT_MS - HEARTBEAT_INTERVAL_MS - 1);
    expect(socket.sent).toHaveLength(2);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('skips sending while the socket is not open', () => {
    startHeartbeat(socket, { onDead });
    socket.readyState = 2;

    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);

    expect(socket.sent).toHaveLength(0);
  });

  it('stops by itself when the socket closes, removing its listeners and timers', () => {
    const remove = vi.spyOn(socket, 'removeEventListener');
    startHeartbeat(socket, { onDead });

    socket.serverClose();
    socket.readyState = 1;
    vi.advanceTimersByTime(120_000);

    expect(socket.sent).toHaveLength(0);
    expect(onDead).not.toHaveBeenCalled();
    expect(remove.mock.calls.map(([type]) => type).sort()).toEqual(['close', 'message']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops when the returned function is called', () => {
    const stop = startHeartbeat(socket, { onDead });

    stop();
    vi.advanceTimersByTime(120_000);

    expect(socket.sent).toHaveLength(0);
    expect(onDead).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
