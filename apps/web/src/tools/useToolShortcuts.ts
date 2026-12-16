import { useEffect, useRef } from 'react';
import { toolShortcut } from './shortcuts';
import type { ToolId } from './tools';

export interface ToolShortcutOptions {
  /** The board is open and joined. */
  enabled: boolean;
  /** An in-canvas editor is open (set by the note and text editors, T12/T16). */
  editing?: boolean;
  onTool(tool: ToolId): void;
}

/** Window-level tool shortcuts (V, H, P, E, T, S, R, A). */
export function useToolShortcuts({ enabled, editing = false, onTool }: ToolShortcutOptions): void {
  const latest = useRef({ editing, onTool });
  useEffect(() => {
    latest.current = { editing, onTool };
  });

  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const tool = toolShortcut(event, { target: event.target, editing: latest.current.editing });
      if (!tool) return;
      event.preventDefault();
      latest.current.onTool(tool);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
