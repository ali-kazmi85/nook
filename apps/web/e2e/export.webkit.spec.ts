import { coreColors } from '@nook/shared';
import { expect, test } from '@playwright/test';
import {
  cspViolations,
  exportAs,
  parseSvg,
  pngDimensions,
  readPng,
  todaysName,
  watchCsp,
} from './exportBoard';
import { openBoard, seed } from './selectionBoard';

/** Export in Safari's engine (#25): its canvas encoding, blob downloads and XML parser. */

test('PNG and SVG export and download in WebKit, under the CSP', async ({ page }) => {
  await watchCsp(page);
  await openBoard(page, 'export-webkit');
  await seed(page, [
    {
      type: 'rect',
      x: -100,
      y: 50,
      w: 200,
      h: 100,
      rotation: 0,
      text: 'Landing & <more>',
      color: 'ink',
      dashed: false,
    },
  ]);

  const png = await exportAs(page, 'PNG');
  expect(png.name).toBe(await todaysName(page, 'export-webkit', 'png'));
  expect(pngDimensions(png.data)).toEqual({ width: (200 + 64) * 2, height: (100 + 64) * 2 });
  // The frame starts at (-132, 18): (-90, 60), inside the rectangle, is at (84, 84).
  const { points } = await readPng(page, png.data, [
    [1, 1],
    [84, 84],
  ]);
  expect(points).toEqual([coreColors.paper, coreColors.surface]);

  const svg = await exportAs(page, 'SVG');
  expect(svg.name).toBe(await todaysName(page, 'export-webkit', 'svg'));
  const parsed = await parseSvg(page, svg.data.toString('utf8'));
  expect(parsed.error).toBeNull();
  expect(parsed.types).toEqual({ rect: 1 });
  expect(parsed.texts).toEqual(['Landing & <more>']);
  expect(await cspViolations(page)).toEqual([]);
});
