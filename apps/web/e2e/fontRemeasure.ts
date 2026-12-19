import { expect, type Page } from '@playwright/test';
import type { NewBoardObject } from '@nook/shared';
import { stubGateway } from './syncStub';

/**
 * Shared by the Chromium and WebKit projects: note text drawn before Inter loads is
 * measured again once it has (comment on #12 from #10). WebKit reports font loads
 * differently from Chromium (no `loadingdone` events), so both engines run it.
 */

interface KonvaNode {
  getAttrs(): Record<string, unknown>;
  textArr: { width: number }[];
}
interface KonvaWindow {
  Konva: {
    stages: { find(selector: string): { find(selector: string): KonvaNode[] }[] }[];
    Text: new (attrs: Record<string, unknown>) => KonvaNode;
  };
  paper?: KonvaNode | undefined;
  __nookTest: { createObjects(objects: NewBoardObject[]): string[] };
}

const NOTE: NewBoardObject = {
  type: 'sticky',
  x: 300,
  y: 200,
  w: 200,
  h: 200,
  rotation: 0,
  text: 'Skip the sign-up. The board name is the invite.',
  color: 'butter',
  fontSize: 16,
};

export async function expectNoteTextRemeasuredAfterFontLoad(page: Page): Promise<void> {
  let release = () => {};
  const fontGate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/inter-latin-opsz-normal-*.woff2', async (route) => {
    await fontGate;
    await route.continue();
  });
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'fonts', displayName: 'Fonts' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  // Waiting for `load` could wait for the held font.
  await page.goto('/b/fonts', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('toolbar', { name: 'Tools' })).toBeVisible();
  await page.evaluate(
    (note) => (window as unknown as KonvaWindow).__nookTest.createObjects([note]),
    NOTE,
  );

  const lines = () =>
    page.evaluate(() => {
      const { Konva } = window as unknown as KonvaWindow;
      const text = Konva.stages[0]?.find('.objects').flatMap((layer) => layer.find('Text'))[0];
      if (!text) return null;
      const fresh = new Konva.Text(text.getAttrs());
      const widths = (node: KonvaNode) => node.textArr.map((line) => Math.round(line.width));
      return { drawn: widths(text), fresh: widths(fresh) };
    });
  await expect.poll(lines).not.toBeNull();
  const inter = () => page.evaluate(() => document.fonts.check("16px 'Inter Variable'"));
  expect(await inter()).toBe(false);
  const before = await lines();
  // Remember the note's paper node: only its text should be rebuilt.
  await page.evaluate(() => {
    const win = window as unknown as KonvaWindow;
    win.paper = win.Konva.stages[0]?.find('.objects').flatMap((layer) => layer.find('Rect'))[0];
  });

  release();
  await expect.poll(inter).toBe(true);
  // The drawn text matches a node measured now, with Inter, not the fallback.
  await expect
    .poll(async () => {
      const now = await lines();
      return now !== null && JSON.stringify(now.drawn) === JSON.stringify(now.fresh);
    })
    .toBe(true);
  expect((await lines())?.drawn).not.toEqual(before?.drawn);
  const samePaper = await page.evaluate(() => {
    const win = window as unknown as KonvaWindow;
    return (
      win.Konva.stages[0]?.find('.objects').flatMap((layer) => layer.find('Rect'))[0] === win.paper
    );
  });
  expect(samePaper).toBe(true);
}
