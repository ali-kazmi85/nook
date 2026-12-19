import {
  createObject,
  getObjectsMap,
  getObjectsSorted,
  getObjectText,
  META_KEY,
  type BoardObject,
  type NewBoardObject,
} from '@nook/shared';
import { addNotes } from '@nook/shared/test-fixtures';
import { applyAwarenessUpdate, type Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { BoardCache } from '@/board/boardCache';
import type { BoardDoc } from '@/board/boardDocSession';
import type { Camera } from './camera';

/**
 * Handles for Playwright, only in builds made with `VITE_TEST_HOOKS=true` (the e2e
 * build): to put objects on a board and read them back, read the camera from outside,
 * and feed in others' presence without a second browser.
 */
export interface NookTestHooks {
  /** Puts objects on the board as if they were already there: not in the undo history. */
  createObjects(objects: readonly NewBoardObject[]): string[];
  /** The board's objects as the doc holds them, back to front. */
  objects(): BoardObject[];
  /** How many entries the doc's meta map holds (seeded padding that arrives last; issue 152). */
  metaEntries(): number;
  camera(): Camera;
  /** Ids of the selected objects. */
  selection(): readonly string[];
  /** Resolves once every doc change so far is written to IndexedDB. */
  persisted(): Promise<void>;
  /** This participant's presence (awareness) state, as it would be broadcast. */
  presence(): Record<string, unknown> | null;
  /** Applies a y-protocols awareness update, as if it came from another participant. */
  receivePresence(update: number[]): void;
  /**
   * Adds sticky notes holding `lengths[i]` characters each, in one transaction, without
   * the helpers' object limit: like a client the gateway has to refuse (#24).
   */
  addNotesUnchecked(lengths: number[]): string[];
  /** Inserts text at the start of an object's text, without the helpers' length cut (#24). */
  insertTextUnchecked(id: string, text: string): void;
  /** Adds a pen stroke of `points` points, without the helpers' point limit (#24). */
  addStrokeUnchecked(points: number): string;
}

declare global {
  interface Window {
    __nookTest?: NookTestHooks;
  }
}

const enabled = import.meta.env.VITE_TEST_HOOKS === 'true';
/** Seeded objects are the board as found, so this participant's undo skips them. */
const SEED_ORIGIN = Symbol('nook.test-seed');
let doc: Y.Doc | null = null;
let awareness: Awareness | null = null;
let camera: Camera | null = null;
let selection: readonly string[] = [];
let cache: BoardCache | null = null;

/** IndexedDB runs read-write transactions on a store in order, so an empty one ends last. */
async function flush(target: BoardCache): Promise<void> {
  await target.loaded;
  if (target.detached) throw new Error('The board cache is closed');
  await new Promise<void>((resolve, reject) => {
    const transaction = target.db.transaction('updates', 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB error'));
  });
}

function install(): void {
  window.__nookTest ??= {
    createObjects(objects) {
      if (!doc) throw new Error('No board is open');
      const target = doc;
      return target.transact(
        () => objects.map((object) => createObject(target, object, SEED_ORIGIN)),
        SEED_ORIGIN,
      );
    },
    objects() {
      if (!doc) throw new Error('No board is open');
      return getObjectsSorted(doc);
    },
    metaEntries() {
      if (!doc) throw new Error('No board is open');
      return doc.getMap(META_KEY).size;
    },
    camera() {
      if (!camera) throw new Error('No canvas is mounted');
      return camera;
    },
    selection() {
      return selection;
    },
    persisted() {
      if (!cache) return Promise.reject(new Error('No board is open'));
      return flush(cache);
    },
    presence() {
      if (!awareness) throw new Error('No board is open');
      return awareness.getLocalState();
    },
    receivePresence(update) {
      if (!awareness) throw new Error('No board is open');
      applyAwarenessUpdate(awareness, Uint8Array.from(update), 'remote');
    },
    addNotesUnchecked(lengths) {
      if (!doc) throw new Error('No board is open');
      return addNotes(doc, lengths);
    },
    insertTextUnchecked(id, text) {
      if (!doc) throw new Error('No board is open');
      const target = getObjectText(doc, id);
      if (!target) throw new Error(`No text on ${id}`);
      target.insert(0, text);
    },
    addStrokeUnchecked(points) {
      if (!doc) throw new Error('No board is open');
      const target = doc;
      const id = `stroke-${points}-${getObjectsMap(target).size}`;
      const stroke = {
        type: 'stroke',
        x: 100,
        y: 100,
        rotation: 0,
        z: 'a0',
        points: Array.from({ length: points * 2 }, (_, i) => (i % 2 ? (i % 7) * 3 : i)),
        color: 'ink',
        width: 3,
      };
      target.transact(() => {
        const map = new Y.Map<unknown>();
        for (const [key, value] of Object.entries(stroke)) map.set(key, value);
        getObjectsMap(target).set(id, map);
      });
      return id;
    },
  };
}

export function exposeBoardForTests(current: BoardDoc): void {
  if (!enabled) return;
  doc = current.doc;
  awareness = current.awareness;
  install();
}

export function exposeCameraForTests(current: Camera): void {
  if (!enabled) return;
  camera = current;
  install();
}

export function exposeCacheForTests(current: BoardCache): void {
  if (!enabled) return;
  cache = current;
  install();
}

export function exposeSelectionForTests(current: readonly string[]): void {
  if (!enabled) return;
  selection = current;
  install();
}
