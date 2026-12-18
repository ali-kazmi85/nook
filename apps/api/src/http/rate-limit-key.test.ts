import { describe, expect, it } from 'vitest';
import {
  createRateLimitKey,
  KEY_FALLBACK_LOG_INTERVAL_MS,
  UNKNOWN_CLIENT_KEY,
  type KeyFallbackEvent,
} from './rate-limit-key';

/** A key function with a manual clock, recording what it logs. */
function keyer() {
  let t = 1_000_000;
  const events: KeyFallbackEvent[] = [];
  const key = createRateLimitKey({ log: (event) => events.push(event), now: () => t });
  return { key, events, advance: (ms: number) => (t += ms) };
}

const rateLimitKey = keyer().key;

describe('rateLimitKey', () => {
  it('keys IPv4 by the full address', () => {
    expect(rateLimitKey('203.0.113.5')).toBe('203.0.113.5');
    expect(rateLimitKey('203.0.113.6')).toBe('203.0.113.6');
  });

  it('keys IPv6 by its /64 prefix in one canonical form', () => {
    const key = '2001:db8:0:0::/64';
    expect(rateLimitKey('2001:db8::1')).toBe(key);
    expect(rateLimitKey('2001:0db8:0000:0000::1')).toBe(key);
    expect(rateLimitKey('2001:0DB8::ABCD')).toBe(key);
    expect(rateLimitKey('2001:db8:0:0:ffff:ffff:ffff:ffff')).toBe(key);
    expect(rateLimitKey('2001:db8:0:0:1234:5678:9abc:def0')).toBe(key);
    expect(rateLimitKey('2001:db8:aa:bb:cc::')).toBe('2001:db8:aa:bb::/64');
  });

  it('gives addresses one bit apart in the first 64 bits different keys', () => {
    expect(rateLimitKey('2001:db8:0:1::1')).toBe('2001:db8:0:1::/64');
    expect(rateLimitKey('2001:db8:0:1::1')).not.toBe(rateLimitKey('2001:db8::1'));
    expect(rateLimitKey('2001:db9::1')).not.toBe(rateLimitKey('2001:db8::1'));
    expect(rateLimitKey('a001:db8::1')).not.toBe(rateLimitKey('2001:db8::1'));
  });

  it('keys loopback and the unspecified address by the all-zero /64', () => {
    expect(rateLimitKey('::1')).toBe('0:0:0:0::/64');
    expect(rateLimitKey('::')).toBe('0:0:0:0::/64');
  });

  it('keys an IPv4-mapped IPv6 address as that IPv4 address', () => {
    expect(rateLimitKey('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(rateLimitKey('::FFFF:CB00:7105')).toBe('203.0.113.5');
    expect(rateLimitKey('0:0:0:0:0:ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(rateLimitKey('::ffff:203.0.113.6')).not.toBe(rateLimitKey('::ffff:203.0.113.5'));
  });

  it('ignores a zone id', () => {
    expect(rateLimitKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(rateLimitKey('fe80::2%lo0')).toBe(rateLimitKey('fe80::1'));
    expect(rateLimitKey('::ffff:203.0.113.5%eth0')).toBe('203.0.113.5');
  });

  it('keys anything that is not an IP address by one shared key, without throwing', () => {
    for (const junk of [
      '',
      '   ',
      'unknown',
      'not-an-ip',
      '01.2.3.4',
      'fe80::1%',
      '999.1.1.1:80',
      '[not-an-ip]:80',
      '[]',
    ]) {
      expect(rateLimitKey(junk), junk).toBe(UNKNOWN_CLIENT_KEY);
    }
    expect(UNKNOWN_CLIENT_KEY).toBe('unknown');
  });

  it('trims surrounding whitespace', () => {
    expect(rateLimitKey(' 203.0.113.5 ')).toBe('203.0.113.5');
    expect(rateLimitKey('\t2001:db8::1 ')).toBe('2001:db8:0:0::/64');
  });

  it('keys an address with a port, or in brackets, by the address inside', () => {
    expect(rateLimitKey('203.0.113.5:443')).toBe('203.0.113.5');
    expect(rateLimitKey('[2001:db8::1]:443')).toBe('2001:db8:0:0::/64');
    expect(rateLimitKey('[2001:db8::ffff:2]')).toBe('2001:db8:0:0::/64');
    expect(rateLimitKey('[::ffff:203.0.113.5]:80')).toBe('203.0.113.5');
    expect(rateLimitKey('203.0.113.6:443')).not.toBe(rateLimitKey('203.0.113.5:443'));
  });
});

describe('rateLimitKey fallback log', () => {
  it('logs a shared-key fallback once per window, with the shape and never the value', () => {
    const { key, events, advance } = keyer();

    key('junk-value-1');
    key('junk-value-2');
    advance(KEY_FALLBACK_LOG_INTERVAL_MS - 1);
    key('junk-value-3');
    expect(events).toEqual([
      { event: 'client_key_fallback', fallback: 'shared', shape: 'other', length: 12 },
    ]);

    advance(1);
    key('[not-an-ip]:80');
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({
      event: 'client_key_fallback',
      fallback: 'shared',
      shape: 'bracketed',
      length: 14,
    });
    expect(JSON.stringify(events)).not.toMatch(/junk|not-an-ip/);
    expect(KEY_FALLBACK_LOG_INTERVAL_MS).toBe(60_000);
  });

  it('logs a port-stripped fallback with its shape and never the address', () => {
    const v4 = keyer();
    v4.key('203.0.113.5:443');
    expect(v4.events).toEqual([
      { event: 'client_key_fallback', fallback: 'port_stripped', shape: 'has-port', length: 15 },
    ]);

    const v6 = keyer();
    v6.key('[2001:db8::1]:443');
    expect(v6.events).toEqual([
      { event: 'client_key_fallback', fallback: 'port_stripped', shape: 'bracketed', length: 17 },
    ]);
    expect(JSON.stringify([...v4.events, ...v6.events])).not.toMatch(/203|2001/);
  });

  it('never logs for valid addresses, empty values or the unknown sentinel', () => {
    const { key, events } = keyer();
    for (const address of ['203.0.113.5', '2001:db8::1', '::ffff:203.0.113.5', 'fe80::1%eth0']) {
      key(address);
    }
    key('');
    key('  ');
    key(UNKNOWN_CLIENT_KEY);
    expect(events).toEqual([]);
  });
});
