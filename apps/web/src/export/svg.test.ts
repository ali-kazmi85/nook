import { coreColors, noteColors, type BoardObject } from '@nook/shared';
import { describe, expect, it } from 'vitest';
import { arrowheadPoints } from '@/canvas/arrowhead';
import { inkHex } from '@/canvas/inkHex';
import type { TextStyle } from '@/canvas/objectStyle';
import { strokeOutline } from '@/canvas/strokeOutline';
import { boardSvg, escapeXml, NOTE_SHADOW_MARGIN, type TextLayout } from './svg';
import { NOTE_SHADOW } from '@/canvas/objectStyle';

const base = { z: 'a0', rotation: 0 } as const;
const frame = { x: -100, y: -50, width: 800, height: 600 };

/** One line per paragraph, at the text's origin: enough to see what reaches the SVG. */
function layoutText(style: TextStyle): TextLayout {
  return {
    anchor: style.align === 'center' ? 'middle' : 'start',
    lines: style.text.split('\n').map((text, i) => ({ text, x: style.x, y: style.y + i * 20 })),
  };
}

const svgOf = (objects: BoardObject[], fontFaces = '') =>
  boardSvg(objects, { frame, layoutText, fontFaces });

const note = (text: string, extra: Partial<BoardObject> = {}): BoardObject =>
  ({
    ...base,
    id: 'n',
    type: 'sticky',
    x: 10,
    y: 20,
    w: 200,
    h: 200,
    text,
    color: 'peach',
    fontSize: 16,
    ...extra,
  }) as BoardObject;

const every: BoardObject[] = [
  note('Skip the sign-up'),
  {
    ...base,
    id: 't',
    type: 'text',
    x: 0,
    y: 0,
    w: 300,
    h: 40,
    text: 'Title',
    color: 'clay',
    fontSize: 34,
  },
  {
    ...base,
    id: 'r',
    type: 'rect',
    x: 300,
    y: 0,
    w: 210,
    h: 76,
    text: 'Landing',
    color: 'ink',
    dashed: false,
  },
  {
    ...base,
    id: 'e',
    type: 'ellipse',
    x: 300,
    y: 100,
    w: 100,
    h: 60,
    text: '',
    color: 'blue',
    dashed: true,
  },
  {
    ...base,
    id: 'l',
    type: 'line',
    x: 0,
    y: 300,
    points: [0, 0, 50, 10],
    color: 'sage',
    dashed: true,
  },
  {
    ...base,
    id: 'a',
    type: 'arrow',
    x: 0,
    y: 350,
    points: [0, 0, 100, 0],
    color: 'ink',
    dashed: false,
    startArrowhead: true,
    endArrowhead: true,
  },
  {
    ...base,
    id: 's',
    type: 'stroke',
    x: 5,
    y: 400,
    points: [0, 0, 10, 5, 20, 0],
    color: 'clay',
    width: 4,
  },
];

const count = (svg: string, pattern: RegExp) => svg.match(pattern)?.length ?? 0;

describe('boardSvg', () => {
  it('is a standalone SVG of the frame on the paper background', () => {
    const svg = svgOf(every);
    expect(svg).toMatch(
      /^<\?xml version="1.0" encoding="UTF-8"\?>\n<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/,
    );
    expect(svg).toContain('width="800" height="600" viewBox="-100 -50 800 600"');
    expect(svg).toContain(
      `<rect data-role="background" x="-100" y="-50" width="800" height="600" fill="${coreColors.paper}"/>`,
    );
  });

  it('draws each object as one group of its type, back to front', () => {
    const svg = svgOf(every);
    for (const object of every)
      expect(count(svg, new RegExp(`data-type="${object.type}"`, 'g'))).toBe(1);
    const order = [...svg.matchAll(/data-type="(\w+)"/g)].map((match) => match[1]);
    expect(order).toEqual(every.map((object) => object.type));
  });

  it('uses rects, ellipses, paths and real text', () => {
    const svg = svgOf(every);
    // The background, the note and the rectangle.
    expect(count(svg, /<rect /g)).toBe(3);
    expect(count(svg, /<ellipse /g)).toBe(1);
    // A line, an arrow's shaft and two heads, and the stroke's outline.
    expect(count(svg, /<path /g)).toBe(5);
    expect(count(svg, /<text /g)).toBe(3);
    for (const words of ['Skip the sign-up', 'Title', 'Landing']) {
      expect(svg).toMatch(new RegExp(`<tspan[^>]*>${words}</tspan>`));
    }
  });

  it('places objects like Konva: translate, then rotate around that point', () => {
    const svg = svgOf([note('', { x: 10.123, y: -20, rotation: -1.5 })]);
    expect(svg).toContain('transform="translate(10.12 -20) rotate(-1.5)"');
    expect(svgOf([note('')])).toContain('transform="translate(10 20)"');
  });

  it('uses the canvas colors, corners and dashes', () => {
    const svg = svgOf(every);
    expect(svg).toContain(`fill="${noteColors.peach}"`);
    expect(svg).toContain(
      `rx="2" fill="${noteColors.peach}" filter="url(#nook-note-shadow-200x200)"`,
    );
    expect(svg).toMatch(
      new RegExp(
        `<rect width="210" height="76" rx="12" fill="${coreColors.surface}" stroke="${coreColors.ink}" stroke-width="2"/>`,
      ),
    );
    expect(svg).toContain(`stroke="${inkHex.blue}" stroke-width="2" stroke-dasharray="5 4"`);
    expect(svg).toContain(
      `stroke="${inkHex.sage}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="6 5"`,
    );
    expect(svg).toMatch(new RegExp(`<text [^>]*fill="${inkHex.clay}"`));
    // A dashed shape in ink is outlined in muted ink, its label too.
    const tentative = svgOf([{ ...(every[2] as BoardObject), dashed: true } as BoardObject]);
    expect(tentative).toContain(`stroke="${coreColors.mutedInk}"`);
    expect(tentative).toMatch(new RegExp(`<text [^>]*fill="${coreColors.mutedInk}"`));
  });

  it('centres shape labels and writes them in Inter 500', () => {
    const svg = svgOf([every[2] as BoardObject]);
    expect(svg).toMatch(
      /<text font-family="'Inter Variable', Inter, system-ui, sans-serif" font-size="18" font-weight="500" fill="[^"]+" text-anchor="middle" xml:space="preserve">/,
    );
  });

  it('draws a stroke as its perfect-freehand outline', () => {
    const stroke = every[6] as Extract<BoardObject, { type: 'stroke' }>;
    const outline = strokeOutline(stroke.points, stroke.pressure, stroke.width, true);
    const d = /data-type="stroke"[^>]*><path d="([^"]+)" fill="([^"]+)"\/>/.exec(svgOf(every));
    expect(d?.[2]).toBe(inkHex.clay);
    const numbers = (d?.[1] ?? '').match(/-?[\d.]+/g)?.map(Number) ?? [];
    expect(numbers).toHaveLength(outline.length);
    numbers.forEach((value, i) => expect(value).toBeCloseTo(outline[i] ?? NaN, 1));
    expect(d?.[1]).toMatch(/^M.* Z$/);
  });

  it('gives arrows the canvas arrowheads, solid on a dashed arrow', () => {
    const arrow = { ...(every[5] as BoardObject), dashed: true } as Extract<
      BoardObject,
      { type: 'arrow' }
    >;
    const svg = svgOf([arrow]);
    const paths = [...svg.matchAll(/<path d="([^"]+)"([^>]*)\/>/g)];
    expect(paths).toHaveLength(3);
    expect(paths[0]?.[2]).toContain('stroke-dasharray="6 5"');
    for (const [i, end] of (['start', 'end'] as const).entries()) {
      const head = arrowheadPoints(arrow.points, end) ?? [];
      const [x0, y0, x1, y1, x2, y2] = head.map((v) => String(Math.round(v * 100) / 100));
      expect(paths[i + 1]?.[1]).toBe(`M${x0} ${y0} L${x1} ${y1} L${x2} ${y2}`);
      expect(paths[i + 1]?.[2]).not.toContain('dasharray');
    }
    const one = svgOf([{ ...arrow, startArrowhead: false }]);
    expect(count(one, /<path /g)).toBe(2);
  });

  it('escapes user text, so markup in a note stays text', () => {
    const svg = svgOf([note('<script>alert(1)</script> & ]]> "quotes" \'too\'')]);
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain(']]>');
    expect(svg).toContain(
      "&lt;script&gt;alert(1)&lt;/script&gt; &amp; ]]&gt; &quot;quotes&quot; 'too'",
    );
  });

  it('replaces characters XML cannot hold', () => {
    expect(escapeXml('a\u0000b\u001Fc￾d\uD800e\tf')).toBe('a�b�c�d�e\tf');
    expect(escapeXml('😀')).toBe('😀');
  });

  it('embeds the font faces and adds the note shadow only when there are notes', () => {
    const svg = svgOf(
      every,
      "@font-face{font-family:'Inter Variable';src:url(data:font/woff2;base64,AAAA)}",
    );
    expect(svg).toContain(
      `<defs><style>@font-face{font-family:'Inter Variable';src:url(data:font/woff2;base64,AAAA)}</style><filter id="nook-note-shadow-200x200"`,
    );
    expect(svgOf(every.slice(1))).not.toContain('<defs>');
  });

  it('never clips a note’s shadow, whatever the note’s size', () => {
    // The shadow reaches its offset plus 3σ (σ = blur / 2) past the note.
    const reach = Math.abs(NOTE_SHADOW.offsetY) + (3 * NOTE_SHADOW.blur) / 2;
    expect(NOTE_SHADOW_MARGIN).toBeGreaterThanOrEqual(reach);
    const sizes: [number, number][] = [
      [1, 1],
      [200, 200],
      [40, 3000],
      [90_000, 30],
      [120.5, 80.25],
    ];
    const svg = svgOf(sizes.map(([w, h], i) => note('', { id: `n${i}`, w, h })));
    for (const [w, h] of sizes) {
      const id = `nook-note-shadow-${w}x${h}`.replace(/\./g, '_');
      expect(svg).toContain(`filter="url(#${id})"`);
      const region = new RegExp(
        `<filter id="${id}" filterUnits="userSpaceOnUse" x="([-\\d.]+)" y="([-\\d.]+)" width="([\\d.]+)" height="([\\d.]+)">`,
      ).exec(svg);
      const [x, y, width, height] = (region?.slice(1) ?? []).map(Number);
      expect(x).toBeLessThanOrEqual(-reach);
      expect(y).toBeLessThanOrEqual(-reach);
      expect((x ?? 0) + (width ?? 0)).toBeGreaterThanOrEqual(w + reach);
      expect((y ?? 0) + (height ?? 0)).toBeGreaterThanOrEqual(h + reach);
    }
    // Notes of one size share a filter.
    const twins = svgOf([note('', { id: 'a' }), note('', { id: 'b', x: 400 })]);
    expect(twins.match(/<filter /g)).toHaveLength(1);
  });

  it('leaves out empty text', () => {
    expect(svgOf([note('')])).not.toContain('<text');
  });
});
