import {
  getObjectsSorted,
  type BoardObject,
  type Drawing,
  type NewBoardObject,
} from '@nook/shared';
import * as Y from 'yjs';
import type { Bounds } from '@/canvas/camera';
import type { ToolContext, ToolId } from '@/tools/tools';

/**
 * A `ToolContext` over a real doc for handler tests. Objects are read from the doc
 * (with any preview on top, like the canvas), and selection, marquee, preview,
 * draft stroke and shape, edits, tool changes and errors are recorded.
 */
export function testToolContext(doc = new Y.Doc()) {
  const state = {
    edited: [] as string[],
    tools: [] as ToolId[],
    selection: [] as readonly string[],
    marquee: null as Bounds | null,
    preview: null as ReadonlyMap<string, BoardObject> | null,
    errors: [] as unknown[],
    draft: null as Drawing | null,
    shapeDraft: null as NewBoardObject | null,
  };
  const ctx: ToolContext = {
    doc,
    get objects() {
      return getObjectsSorted(doc);
    },
    edit: (id) => state.edited.push(id),
    setTool: (id) => state.tools.push(id),
    get selection() {
      return state.selection;
    },
    select: (ids) => {
      state.selection = ids;
    },
    showMarquee: (marquee) => {
      state.marquee = marquee;
    },
    preview: (objects) => {
      state.preview = objects;
    },
    fail: (error) => state.errors.push(error),
    showDraft: (drawing) => {
      state.draft = drawing;
    },
    showShapeDraft: (object) => {
      state.shapeDraft = object;
    },
  };
  return { doc, ctx, state };
}
