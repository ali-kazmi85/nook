import { describe, expect, it } from 'vitest';
import { rateLimitKey, UNKNOWN_CLIENT_KEY } from './rate-limit-key';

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
      '1.2.3.4:80',
      '[::1]',
      '01.2.3.4',
      'fe80::1%',
    ]) {
      expect(rateLimitKey(junk), junk).toBe(UNKNOWN_CLIENT_KEY);
    }
    expect(UNKNOWN_CLIENT_KEY).toBe('unknown');
  });

  it('trims surrounding whitespace', () => {
    expect(rateLimitKey(' 203.0.113.5 ')).toBe('203.0.113.5');
    expect(rateLimitKey('\t2001:db8::1 ')).toBe('2001:db8:0:0::/64');
  });
});
