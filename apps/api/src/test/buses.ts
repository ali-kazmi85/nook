import { EventEmitter } from 'node:events';
import type { Bus, BusHandler, BusMessage } from '../sync/bus';
import { decodeControlFrame } from '../sync/peers';
import { decodeFrame } from '../sync/protocol';

/** What one instance PUBLISHed, by frame type. */
export type Published = string[];

/** Records the type of every frame published through this wrapper of `bus`. */
export function recording(bus: Bus, published: Published): Bus {
  return {
    ...bus,
    async publish(channel, message) {
      const type = decodeControlFrame(message.data)?.type ?? decodeFrame(message.data)?.type;
      published.push(type ?? 'unknown');
      return bus.publish(channel, message);
    },
  };
}

/**
 * An in-process bus with a slow link: each message is delivered `deliverMs` late,
 * and each PUBLISH reports its receivers `replyMs(frame)` late.
 */
export function laggingBus({
  deliverMs = 0,
  replyMs = (): number => 0,
}: {
  deliverMs?: number;
  replyMs?: (frame: Uint8Array) => number;
}): Bus {
  const emitter = new EventEmitter();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  return {
    async subscribe(channel, handler: BusHandler) {
      emitter.on(channel, handler);
      return async () => void emitter.off(channel, handler);
    },
    async publish(channel, message) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        emitter.emit(channel, message);
      }, deliverMs);
      timers.add(timer);
      const receivers = emitter.listenerCount(channel);
      await new Promise((resolve) => setTimeout(resolve, replyMs(message.data)));
      return receivers;
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      emitter.removeAllListeners();
    },
  };
}

/** How the hub treats one instance's subscription. */
export interface Link {
  /** Not counted by PUBLISH and gets nothing, like a Redis subscriber that is reconnecting. */
  deaf?: boolean;
  /** Messages this instance is deaf to: neither counted by PUBLISH nor received. */
  miss?: (frame: Uint8Array) => boolean;
  /** Messages this instance never receives. */
  drop?: (frame: Uint8Array) => boolean;
  /** Delivers a message to this instance this many ms late. */
  delayMs?: (frame: Uint8Array) => number;
}

interface HubSubscription {
  name: string;
  onResubscribed: (() => void) | undefined;
}

/**
 * One in-process bus shared by named instances, where each instance's link can be
 * made deaf, lossy or slow independently of the others.
 */
export function busHub() {
  const channels = new Map<string, Map<BusHandler, HubSubscription>>();
  const links = new Map<string, Link>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  function deliver(handler: BusHandler, message: BusMessage, ms: number) {
    if (ms <= 0) return handler(message);
    const timer = setTimeout(() => {
      timers.delete(timer);
      handler(message);
    }, ms);
    timers.add(timer);
  }

  return {
    link(name: string, link: Link) {
      links.set(name, link);
    },
    /** Tells the instance's subscriptions they were subscribed again, like a Redis reconnect (#90). */
    resubscribed(name: string) {
      for (const subs of channels.values()) {
        for (const sub of subs.values()) if (sub.name === name) sub.onResubscribed?.();
      }
    },
    view(name: string): Bus {
      return {
        async subscribe(channel, handler, onResubscribed) {
          const subs = channels.get(channel) ?? new Map<BusHandler, HubSubscription>();
          channels.set(channel, subs);
          subs.set(handler, { name, onResubscribed });
          return async () => void subs.delete(handler);
        },
        async publish(channel, message) {
          let receivers = 0;
          for (const [handler, { name: receiver }] of channels.get(channel) ?? []) {
            const link = links.get(receiver) ?? {};
            if (link.deaf || link.miss?.(message.data)) continue;
            receivers += 1;
            if (!link.drop?.(message.data))
              deliver(handler, message, link.delayMs?.(message.data) ?? 0);
          }
          return receivers;
        },
        async close() {
          for (const timer of timers) clearTimeout(timer);
          timers.clear();
        },
      };
    },
  };
}
