import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect } from './test/ws';
import server from './vercel-sync';

describe('Vercel WebSocket gateway function', () => {
  let base = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('answers plain HTTP with 426 Upgrade Required', async () => {
    const res = await fetch(`http://${base}/api/sync/room`);

    expect(res.status).toBe(426);
  });

  it('relays between two sockets in the same room', async () => {
    const a = await connect(`ws://${base}/api/sync/fn-room`);
    const b = await connect(`ws://${base}/api/sync/fn-room`);

    a.ws.send('ping');

    expect(await b.waitFor(1)).toEqual(['ping']);
    a.ws.close();
    b.ws.close();
    await Promise.all([a.closed, b.closed]);
  });
});
