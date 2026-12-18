import { describe, expect, it } from 'vitest';
import { PRODUCTION_IP_LIMITS } from './env';
import { testGatewayLimits } from './test-limits';

describe('test gateway limits (E2E_WS_SOCKETS_PER_IP, E2E_WS_CONNECTIONS_PER_MINUTE)', () => {
  it('are the production limits, 16 sockets and 60 connections a minute', () => {
    expect(PRODUCTION_IP_LIMITS).toEqual({ maxSocketsPerIp: 16, connectionsPerMinute: 60 });
  });

  it('are absent when neither variable is set', () => {
    expect(testGatewayLimits({}, PRODUCTION_IP_LIMITS)).toBeNull();
  });

  it('take both values', () => {
    const env = { E2E_WS_SOCKETS_PER_IP: '64', E2E_WS_CONNECTIONS_PER_MINUTE: '1000' };
    expect(testGatewayLimits(env, PRODUCTION_IP_LIMITS)).toEqual({
      maxSocketsPerIp: 64,
      connectionsPerMinute: 1000,
    });
  });

  it('keep the default for the one left unset', () => {
    expect(testGatewayLimits({ E2E_WS_SOCKETS_PER_IP: '64' }, PRODUCTION_IP_LIMITS)).toEqual({
      maxSocketsPerIp: 64,
      connectionsPerMinute: 60,
    });
    expect(
      testGatewayLimits({ E2E_WS_CONNECTIONS_PER_MINUTE: '1000' }, PRODUCTION_IP_LIMITS),
    ).toEqual({ maxSocketsPerIp: 16, connectionsPerMinute: 1000 });
  });

  it('accept the ends of the range', () => {
    const env = { E2E_WS_SOCKETS_PER_IP: '1', E2E_WS_CONNECTIONS_PER_MINUTE: '10000' };
    expect(testGatewayLimits(env, PRODUCTION_IP_LIMITS)).toEqual({
      maxSocketsPerIp: 1,
      connectionsPerMinute: 10000,
    });
  });

  it.each(['', 'abc', '0', '-1', '1.5', '1e3', ' 64', '10001'])(
    'refuse %j, naming the variable',
    (value) => {
      expect(() =>
        testGatewayLimits({ E2E_WS_SOCKETS_PER_IP: value }, PRODUCTION_IP_LIMITS),
      ).toThrow(`E2E_WS_SOCKETS_PER_IP must be an integer from 1 to 10000, not "${value}"`);
      expect(() =>
        testGatewayLimits({ E2E_WS_CONNECTIONS_PER_MINUTE: value }, PRODUCTION_IP_LIMITS),
      ).toThrow(`E2E_WS_CONNECTIONS_PER_MINUTE must be an integer from 1 to 10000`);
    },
  );

  it('are refused on Vercel', () => {
    expect(() =>
      testGatewayLimits({ VERCEL: '1', E2E_WS_SOCKETS_PER_IP: '64' }, PRODUCTION_IP_LIMITS),
    ).toThrow('E2E_WS_SOCKETS_PER_IP must not be set on Vercel');
    expect(testGatewayLimits({ VERCEL: '1' }, PRODUCTION_IP_LIMITS)).toBeNull();
  });
});
