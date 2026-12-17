import type { SocketSlots } from '../sync/socket-slots';

/** In-process slots that several test gateways share, like the Redis ones. */
export interface SharedSlots extends SocketSlots {
  held(ip: string): number;
  /** Every claim so far, granted or not. */
  readonly claims: number;
  /** Holds every claim until the returned function is called. */
  pause(): () => void;
}

export function sharedSlots(limit: number): SharedSlots {
  const counts = new Map<string, number>();
  let gate: Promise<void> = Promise.resolve();
  let claims = 0;
  return {
    async claim(ip) {
      claims += 1;
      await gate;
      const held = counts.get(ip) ?? 0;
      if (held >= limit) return null;
      counts.set(ip, held + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        counts.set(ip, (counts.get(ip) ?? 1) - 1);
      };
    },
    held: (ip) => counts.get(ip) ?? 0,
    get claims() {
      return claims;
    },
    pause() {
      let resume: () => void = () => undefined;
      gate = new Promise((resolve) => (resume = resolve));
      return resume;
    },
    async close() {
      counts.clear();
    },
  };
}
