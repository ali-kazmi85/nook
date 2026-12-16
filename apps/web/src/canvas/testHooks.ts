import { createObject, LOCAL_ORIGIN, type NewBoardObject } from '@nook/shared';
import type * as Y from 'yjs';
import type { Camera } from './camera';

/**
 * Handles for Playwright, only in builds made with `VITE_TEST_HOOKS=true` (the e2e
 * build). Until the sync client (#20) exists there is no other way to put objects
 * on a board or to read the camera from outside.
 */
export interface NookTestHooks {
  createObjects(objects: readonly NewBoardObject[]): string[];
  camera(): Camera;
}

declare global {
  interface Window {
    __nookTest?: NookTestHooks;
  }
}

const enabled = import.meta.env.VITE_TEST_HOOKS === 'true';
let doc: Y.Doc | null = null;
let camera: Camera | null = null;

function install(): void {
  window.__nookTest ??= {
    createObjects(objects) {
      if (!doc) throw new Error('No board is open');
      const target = doc;
      return target.transact(
        () => objects.map((object) => createObject(target, object)),
        LOCAL_ORIGIN,
      );
    },
    camera() {
      if (!camera) throw new Error('No canvas is mounted');
      return camera;
    },
  };
}

export function exposeDocForTests(current: Y.Doc): void {
  if (!enabled) return;
  doc = current;
  install();
}

export function exposeCameraForTests(current: Camera): void {
  if (!enabled) return;
  camera = current;
  install();
}
