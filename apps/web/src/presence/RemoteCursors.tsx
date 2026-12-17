import { MousePointer2 } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type { Awareness } from 'y-protocols/awareness';
import { worldToScreen, type Camera, type Point } from '@/canvas/camera';
import { easeToward, remoteCursors, type RemoteCursor } from './cursors';
import { changedOthers, remotePresences, type AwarenessChange } from './participants';
import styles from './RemoteCursors.module.css';

interface RemoteCursorsProps {
  awareness: Awareness;
  camera: Camera;
  /** This participant's id: their other tabs' pointers aren't someone else's. */
  selfId: string | null;
}

type Person = Omit<RemoteCursor, 'at'>;

interface Motion {
  shown: Point;
  target: Point;
}

const samePeople = (a: readonly Person[], b: readonly Person[]) =>
  a.length === b.length &&
  a.every(
    (p, i) => p.clientId === b[i]?.clientId && p.name === b[i]?.name && p.color === b[i]?.color,
  );

/**
 * Others' live cursors with name tags (RT-03), at their world positions. React renders
 * who has a cursor on the canvas; where each one is goes straight to the DOM, easing
 * toward the latest 15 Hz position every animation frame, so moves never re-render.
 */
export function RemoteCursors({ awareness, camera, selfId }: RemoteCursorsProps) {
  const [people, setPeople] = useState<readonly Person[]>([]);
  const nodes = useRef(new Map<number, HTMLElement>());
  const motion = useRef(new Map<number, Motion>());
  const cameraRef = useRef(camera);

  const place = useCallback((clientId: number) => {
    const node = nodes.current.get(clientId);
    const moving = motion.current.get(clientId);
    if (!node || !moving) return;
    const { x, y } = worldToScreen(cameraRef.current, moving.shown);
    node.style.transform = `translate(${x}px, ${y}px)`;
  }, []);

  const placeAll = useCallback(() => {
    for (const clientId of motion.current.keys()) place(clientId);
  }, [place]);

  useLayoutEffect(() => {
    cameraRef.current = camera;
    placeAll();
  }, [camera, placeAll]);

  useEffect(() => {
    const moving = motion.current;
    let frame = 0;
    let last = 0;

    function tick(now: number) {
      const elapsed = now - last;
      last = now;
      let unsettled = false;
      for (const entry of moving.values()) {
        if (entry.shown === entry.target) continue;
        entry.shown = easeToward(entry.shown, entry.target, elapsed);
        if (entry.shown !== entry.target) unsettled = true;
      }
      placeAll();
      frame = unsettled ? requestAnimationFrame(tick) : 0;
    }

    function update() {
      const cursors = remoteCursors(remotePresences(awareness), selfId);
      const present = new Set<number>();
      for (const { clientId, at } of cursors) {
        present.add(clientId);
        const entry = moving.get(clientId);
        // A cursor that (re)appears starts where it is, rather than sliding in.
        if (entry) entry.target = at;
        else moving.set(clientId, { shown: at, target: at });
      }
      for (const clientId of moving.keys()) if (!present.has(clientId)) moving.delete(clientId);
      const next = cursors.map(({ clientId, name, color }) => ({ clientId, name, color }));
      setPeople((current) => (samePeople(current, next) ? current : next));
      if (frame === 0) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    }

    function onChange(change: AwarenessChange) {
      if (changedOthers(awareness, change)) update();
    }

    update();
    awareness.on('change', onChange);
    return () => {
      awareness.off('change', onChange);
      cancelAnimationFrame(frame);
      moving.clear();
    };
  }, [awareness, selfId, placeAll]);

  return (
    <div className={styles.layer} aria-hidden="true">
      {people.map(({ clientId, name, color }) => (
        <div
          key={clientId}
          ref={(node) => {
            if (!node) return;
            nodes.current.set(clientId, node);
            place(clientId);
            return () => {
              nodes.current.delete(clientId);
            };
          }}
          className={styles.cursor}
          style={{ '--cursor-color': color } as CSSProperties}
          data-remote-cursor={name}
        >
          <MousePointer2 className={styles.arrow} size={22} strokeWidth={1.5} />
          <span className={styles.tag}>{name}</span>
        </div>
      ))}
    </div>
  );
}
