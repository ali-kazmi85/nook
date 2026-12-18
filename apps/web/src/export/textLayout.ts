import { Text } from 'konva/lib/shapes/Text';
import type { TextStyle } from '@/canvas/objectStyle';
import type { TextLayout } from './svg';

/**
 * Lays text out the way the canvas draws it, by asking a Konva text node: the same
 * wrapping, line height, vertical centring and ellipsis. Konva puts each line's
 * alphabetic baseline half the font's ascent-minus-descent below the middle of its line.
 */
export function layoutText(style: TextStyle): TextLayout {
  const node = new Text(style);
  try {
    const lineHeight = style.lineHeight * style.fontSize;
    const metrics = node.measureSize('M');
    const baseline =
      node._getTextTop() +
      (metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2 +
      lineHeight / 2;
    const centred = style.align === 'center';
    const x = style.x + (centred ? style.width / 2 : (style.padding ?? 0));
    return {
      anchor: centred ? 'middle' : 'start',
      lines: node.textArr.map((line, i) => ({
        text: line.text,
        x,
        y: style.y + baseline + i * lineHeight,
      })),
    };
  } finally {
    node.destroy();
  }
}
