import {
  createObject,
  deleteObjects,
  getObject,
  LOCAL_ORIGIN,
  type NewBoardObject,
} from '@nook/shared';
import type * as Y from 'yjs';
import type { Point } from '@/canvas/camera';
import { objectAt } from '@/canvas/hitTest';
import { roundHundredths as round } from '@/canvas/precision';
import { historyFor } from '@/history/undoHistory';
import { FONT_SIZES } from '@/canvas/selectionStyle';
import { TEXT_LINE_HEIGHT } from '@/canvas/textMetrics';
import type { ToolContext, ToolPointerEvent } from './tools';

/** New text boxes wrap at this width (world units); the selection handles resize them. */
export const TEXT_WIDTH = 240;
export const TEXT_FONT_SIZE = FONT_SIZES.m;

/** An empty one-line text box whose first line is centred on `at`, starting there. */
export function newText(at: Point): Extract<NewBoardObject, { type: 'text' }> {
  const lineHeight = TEXT_FONT_SIZE * TEXT_LINE_HEIGHT;
  return {
    type: 'text',
    x: round(at.x),
    y: round(at.y - lineHeight / 2),
    w: TEXT_WIDTH,
    h: round(lineHeight),
    rotation: 0,
    text: '',
    color: 'ink',
    fontSize: TEXT_FONT_SIZE,
  };
}

/**
 * The text tool (T): a click adds a text box and opens it for typing, or opens the text
 * box under the pointer. Either way the rail goes back to select. A new box is a draft
 * in the undo history until editing ends (`discardIfEmpty`).
 */
export function textPointerUp(event: ToolPointerEvent, context: ToolContext): void {
  if (event.button !== 0) return;
  const hit = objectAt(context.objects, event.world);
  let id = hit?.type === 'text' ? hit.id : null;
  if (id === null) {
    id = createObject(context.doc, newText(event.world), LOCAL_ORIGIN);
    historyFor(context.doc).beginDraft(id);
  }
  context.setTool('select');
  context.edit(id);
}

/**
 * Editing ended: a text box left with no visible text is removed. Returns whether it
 * was. A draft removed this way is taken back from the undo history too.
 */
export function discardIfEmpty(doc: Y.Doc, id: string): boolean {
  const object = getObject(doc, id);
  const history = historyFor(doc);
  if (object?.type !== 'text' || object.text.trim() !== '') {
    history.endDraft(id);
    return false;
  }
  return history.discardDraft(id) || deleteObjects(doc, [id], LOCAL_ORIGIN) > 0;
}
