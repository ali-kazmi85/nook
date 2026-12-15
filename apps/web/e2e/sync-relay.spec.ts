import { expect, test, type Page } from '@playwright/test';

/** Opens a gateway socket from the page and collects what it receives. */
async function joinRoom(page: Page, room: string) {
  await page.goto('/');
  await page.evaluate(async (room) => {
    const url = new URL(`/api/sync/${room}`, location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const received: string[] = [];
    ws.addEventListener('message', (event: MessageEvent<ArrayBuffer>) => {
      received.push(new TextDecoder().decode(event.data));
    });
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
    });
    Object.assign(window, { nookSpike: { ws, received } });
  }, room);
}

type SpikeWindow = Window & { nookSpike: { ws: WebSocket; received: string[] } };

const received = (page: Page) =>
  page.evaluate(() => (window as unknown as SpikeWindow).nookSpike.received);

test('two browsers in the same room relay messages through the gateway', async ({ browser }) => {
  const room = `e2e-${Date.now()}`;
  const alice = await browser.newContext();
  const bob = await browser.newContext();
  const outsider = await browser.newContext();
  const [a, b, o] = await Promise.all([alice.newPage(), bob.newPage(), outsider.newPage()]);
  await joinRoom(a, room);
  await joinRoom(b, room);
  await joinRoom(o, `${room}-other`);

  await a.evaluate(() => (window as unknown as SpikeWindow).nookSpike.ws.send('hi from alice'));
  await expect.poll(() => received(b)).toEqual(['hi from alice']);

  await b.evaluate(() => (window as unknown as SpikeWindow).nookSpike.ws.send('hi from bob'));
  await expect.poll(() => received(a)).toEqual(['hi from bob']);

  expect(await received(o)).toEqual([]);
  await Promise.all([alice.close(), bob.close(), outsider.close()]);
});
