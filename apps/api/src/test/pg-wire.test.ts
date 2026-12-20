import { describe, expect, it } from 'vitest';
import { ServerMessageCounter } from './pg-wire';

/** One server message: type byte, length (counting itself), body. */
function message(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'latin1');
  header.writeInt32BE(4 + body.length, 1);
  return Buffer.concat([header, body]);
}

/** What a server sends for one extended-protocol statement, then two simple ones. */
const stream = Buffer.concat([
  message('1'),
  message('2'),
  message('T', Buffer.from('\0\0')),
  // A body holding bytes that look like headers: framing must skip them by length.
  message('D', Buffer.from('Z\0\0\0\x04C\0\0\0\x04', 'latin1')),
  message('C', Buffer.from('INSERT 0 3\0')),
  message('Z', Buffer.from('I')),
  message('C', Buffer.from('BEGIN\0')),
  message('Z', Buffer.from('T')),
  message('C', Buffer.from('COMMIT\0')),
  message('Z', Buffer.from('I')),
]);

describe('ServerMessageCounter', () => {
  it('counts the same messages however the stream is split in two', () => {
    for (let at = 0; at <= stream.length; at++) {
      const counter = new ServerMessageCounter();
      counter.feed(stream.subarray(0, at));
      counter.feed(stream.subarray(at));
      expect(
        [counter.count('Z'), counter.count('C'), counter.count('D')],
        `split at ${at}`,
      ).toEqual([3, 3, 1]);
    }
  });

  it('counts the same messages fed one byte at a time', () => {
    const counter = new ServerMessageCounter();
    for (let i = 0; i < stream.length; i++) counter.feed(stream.subarray(i, i + 1));
    expect([counter.count('Z'), counter.count('C'), counter.count('X')]).toEqual([3, 3, 0]);
  });

  it('leaves out a message that has not fully arrived', () => {
    const counter = new ServerMessageCounter();
    const last = message('Z', Buffer.from('I'));
    counter.feed(last.subarray(0, last.length - 1));
    expect(counter.count('Z')).toBe(0);
    counter.feed(last.subarray(last.length - 1));
    expect(counter.count('Z')).toBe(1);
  });

  it('counts nothing after an SSL refusal byte puts the stream out of step, and says so', () => {
    const counter = new ServerMessageCounter();
    counter.feed(Buffer.concat([Buffer.from('N'), stream]));
    expect([counter.count('Z'), counter.count('C'), counter.count('N')]).toEqual([0, 0, 0]);
    expect(counter.inStep()).toBe(false);
  });

  it('is in step only between whole messages', () => {
    const counter = new ServerMessageCounter();
    expect(counter.inStep()).toBe(true);
    for (let i = 0; i < stream.length; i++) {
      counter.feed(stream.subarray(i, i + 1));
      const boundary = [5, 10, 17, 32].includes(i + 1);
      if (boundary) expect(counter.inStep(), `after byte ${i + 1}`).toBe(true);
      if (i + 1 === 3) expect(counter.inStep()).toBe(false);
    }
    expect(counter.inStep()).toBe(true);
  });

  it.each([
    ['a type byte no server sends', Buffer.from([0x78, 0, 0, 0, 4])],
    ['a length under 4', Buffer.from([0x5a, 0, 0, 0, 3, 0x49])],
    ['a negative length', Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff, 0x49])],
  ])('refuses a stream out of step: %s', (_, bytes) => {
    const counter = new ServerMessageCounter();
    counter.feed(message('Z', Buffer.from('I')));
    expect(() => counter.feed(bytes)).not.toThrow();
    counter.feed(message('Z', Buffer.from('I')));
    expect(() => counter.count('Z')).toThrow('not a Postgres server message');
    expect(counter.inStep()).toBe(false);
  });
});
