import { afterEach, describe, expect, it } from 'vitest';
import { removeAwarenessStates } from 'y-protocols/awareness';
import type WebSocket from 'ws';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestClient, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus, type Bus } from './bus';
import { BUS_SUBSCRIBE_RETRY } from './bus-link';
import { createSyncGateway, WELCOME_INTERVAL_MS } from './gateway';
import { MAX_BUS_PRESENCE_CLOCK as CAP } from './presence-owners';
import {
  awarenessFrame,
  decodeAwarenessUpdate,
  decodeFrame,
  encodeAwarenessEntries,
  type AwarenessEntry,
} from './protocol';
import { boardChannel, Room } from './room';
import type { BoardRef } from './store';

/**
 * #98: every path where a clock the gateway makes can meet the bus cap (2^52), at the
 * three clocks around it. Whatever is refused there, the presence both instances show
 * ends up consistent: an owner can always remove its state, a departure is always
 * applied and relayed, and nothing waits for the 30 s timeout because of a refusal.
 *
 * A fake instance (`peer`) first shows and removes the id at clocks just below, so the
 * next socket to claim it gets its clocks shifted to wherever the case needs them.
 */
const ID = 888;
const TARGETS = [CAP - 2, CAP - 1, CAP] as const;
const label = (target: number) => `2^52${target === CAP ? '' : ` - ${CAP - target}`}`;

const presence = (clock: number, state: unknown) =>
  awarenessFrame(encodeAwarenessEntries([{ clientId: ID, clock, json: JSON.stringify(state) }]));

describe('presence clocks at the bus cap (#98)', () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];
  let raws: TestClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    for (const raw of raws) raw.ws.terminate();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
    raws = [];
  });

  /**
   * Two instances with a watcher each, after `peer` left the id at `departure`: the
   * next socket's first state for it then lands at `departure + 1`.
   */
  async function twoInstances(departure: number) {
    const store = new MemoryStore();
    const ref = store.addBoard('room');
    const bus = createMemoryBus();
    const events: Record<string, unknown>[] = [];
    const urls: string[] = [];
    for (let n = 0; n < 2; n += 1) {
      const gateway = createSyncGateway({ bus, store, log: (e) => events.push(e) });
      const server = await serveGateway(gateway);
      servers.push(server);
      urls.push(`${server.url}/api/sync/room`);
    }
    const watchers: YClient[] = [];
    for (const url of urls) {
      const watcher = new YClient();
      clients.push(watcher);
      await watcher.connect(url);
      watchers.push(watcher);
    }
    const channel = boardChannel(ref.id);
    const fromPeer = (data: Uint8Array) => bus.publish(channel, { origin: 'peer', data });
    await fromPeer(presence(departure - 1, { name: 'Peer' }));
    await fromPeer(presence(departure, null));
    for (const w of watchers)
      await w.until(() => (w.awareness.meta.get(ID)?.clock ?? 0) === departure);

    const socket = async (on: 0 | 1) => {
      const raw = await connect(urls[on] ?? '');
      raws.push(raw);
      return raw;
    };
    const shows = async (name: string) => {
      for (const w of watchers)
        await w.until(() => w.awareness.getStates().get(ID)?.name === name, 2_000);
    };
    const gone = async () => {
      for (const w of watchers) await w.until(() => !w.awareness.getStates().has(ID), 2_000);
    };
    const keeps = async (name: string | undefined) => {
      await settle(300);
      for (const w of watchers) expect(w.awareness.getStates().get(ID)?.name).toBe(name);
    };
    /** Nothing an instance made was refused by the other; `local` refusals happened at a socket. */
    const refusals = () => {
      const rejected = events.filter((e) => e.event === 'awareness_rejected');
      expect(rejected.filter((e) => e.source === 'bus')).toEqual([]);
      return rejected.filter((e) => e.reason === 'invalid-state').length;
    };
    return { socket, shows, gone, keeps, refusals };
  }

  describe("an owner's own entries", () => {
    for (const on of [0, 1] as const) {
      const where = on === 0 ? 'the first instance' : 'the other instance';
      for (const target of TARGETS) {
        const fits = target < CAP;
        it(`a state at ${label(target)} on ${where} is ${fits ? 'shown' : 'refused'} everywhere`, async () => {
          const c = await twoInstances(target - 1);
          const owner = await c.socket(on);
          owner.ws.send(presence(1, { name: 'A1' }));
          if (fits) await c.shows('A1');
          else await c.keeps(undefined);
          expect(c.refusals()).toBe(fits ? 0 : 1);
          owner.ws.close();
          await c.gone();
        });

        it(`a renewal at ${label(target)} on ${where} is ${fits ? 'shown' : 'refused, the state kept'}`, async () => {
          const c = await twoInstances(target - 2);
          const owner = await c.socket(on);
          owner.ws.send(presence(1, { name: 'A1' }));
          await c.shows('A1');
          owner.ws.send(presence(2, { name: 'A2' }));
          if (fits) await c.shows('A2');
          else await c.keeps('A1');
          expect(c.refusals()).toBe(fits ? 0 : 1);
          owner.ws.close();
          await c.gone();
        });

        it(`a removal at ${label(target)} on ${where} is applied everywhere`, async () => {
          const c = await twoInstances(target - 2);
          const owner = await c.socket(on);
          owner.ws.send(presence(1, { name: 'A1' }));
          await c.shows('A1');
          owner.ws.send(presence(2, null));
          await c.gone();
          expect(c.refusals()).toBe(0);
        });

        // A departure goes out at its state's clock, so one at 2^52 would need a state
        // there, which is refused: then there is nothing to depart.
        it(`a departure (disconnect) at ${label(target)} on ${where} is applied everywhere`, async () => {
          const c = await twoInstances(target - 1);
          const owner = await c.socket(on);
          owner.ws.send(presence(1, { name: 'A1' }));
          if (fits) await c.shows('A1');
          else await c.keeps(undefined);
          owner.ws.close();
          await c.gone();
          await c.keeps(undefined);
          expect(c.refusals()).toBe(fits ? 0 : 1);
        });
      }

      it(`a removal sent past the cap on ${where} is applied everywhere`, async () => {
        const c = await twoInstances(CAP - 3);
        const owner = await c.socket(on);
        owner.ws.send(presence(1, { name: 'A1' }));
        await c.shows('A1');
        owner.ws.send(presence(1_000, null));
        await c.gone();
        expect(c.refusals()).toBe(0);
      });
    }
  });

  describe('a held claim taking over', () => {
    const releases = [
      ['the owner leaves', (owner: TestClient) => owner.ws.close()],
      ['the owner removes its state', (owner: TestClient) => owner.ws.send(presence(2, null))],
    ] as const;
    for (const [how, release] of releases) {
      for (const claimOn of [0, 1] as const) {
        const where = claimOn === 0 ? 'the same instance' : 'the other instance';
        for (const target of TARGETS) {
          const fits = target < CAP;
          it(`when ${how}, a claim on ${where} landing at ${label(target)} ${fits ? 'takes over' : 'is refused, and the departure stands'}`, async () => {
            // Where the claim lands: one above the departure it replaces. Leaving, the
            // owner departs at its state's clock on the bus, and the same instance hands
            // over one above that; a removal comes one above the state everywhere.
            const remoteDeparture = how === 'the owner leaves' && claimOn === 1;
            const ownerAt = target - (remoteDeparture ? 1 : 2);
            const c = await twoInstances(ownerAt - 1);
            const owner = await c.socket(0);
            owner.ws.send(presence(1, { name: 'Owner' }));
            await c.shows('Owner');
            const claimant = await c.socket(claimOn);
            claimant.ws.send(presence(1, { name: 'Claim' }));
            await c.keeps('Owner');

            release(owner);

            if (fits) await c.shows('Claim');
            else await c.gone();
            expect(c.refusals()).toBe(fits ? 0 : 1);
            claimant.ws.close();
            await c.gone();
            await c.keeps(undefined);
          });
        }
      }
    }
  });
});

describe('a held claim taking over at a timeout, at the bus cap (#98)', () => {
  function fakeSocket() {
    const received: Uint8Array[] = [];
    const socket = {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: (data: Uint8Array) => void received.push(data),
      close: () => undefined,
    };
    return { socket: socket as unknown as WebSocket, received };
  }

  const entriesIn = (frames: Uint8Array[]): AwarenessEntry[] =>
    frames.flatMap((data) => {
      const frame = decodeFrame(data);
      return frame?.type === 'awareness' ? (decodeAwarenessUpdate(frame.update) ?? []) : [];
    });

  function room(
    board: BoardRef,
    store: MemoryStore,
    bus: Bus,
    instanceId: string,
    events: Record<string, unknown>[],
  ) {
    return new Room({
      board,
      store,
      bus,
      instanceId,
      log: (e) => events.push(e),
      maxBufferedBytes: 1024 * 1024,
      behindStallMs: 25_000,
      compactAfter: 100,
      compactAfterBytes: 1024 * 1024,
      reloadIntervalMs: 0,
      waitUntil: () => undefined,
      peerReplyTimeoutMs: 100,
      aloneProbeMs: 60_000,
      awarenessPublishMs: 0,
      recoverRetryMs: 5_000,
      maxCatchUpBytes: 1024 * 1024,
      busRetry: BUS_SUBSCRIBE_RETRY,
      welcomeIntervalMs: WELCOME_INTERVAL_MS,
    });
  }

  for (const target of TARGETS) {
    const fits = target < CAP;
    it(`a claim landing at ${label(target)} ${fits ? 'takes over on both instances' : 'is refused, and the id stays gone'}`, async () => {
      const store = new MemoryStore();
      const ref = store.addBoard('room');
      const bus = createMemoryBus();
      const events: Record<string, unknown>[] = [];
      const first = room(ref, store, bus, 'first', events);
      const second = room(ref, store, bus, 'second', events);
      await Promise.all([first.subscription, second.subscription]);
      const watchers = [fakeSocket(), fakeSocket()];
      const [here, there] = watchers as [
        ReturnType<typeof fakeSocket>,
        ReturnType<typeof fakeSocket>,
      ];
      await first.join(here.socket);
      await second.join(there.socket);
      const owner = fakeSocket();
      const claimant = fakeSocket();
      await first.join(owner.socket);
      await first.join(claimant.socket);
      const channel = boardChannel(ref.id);
      // The owner's state lands at target - 1; a timeout leaves its clock, so the claim
      // lands one above it.
      await bus.publish(channel, { origin: 'peer', data: presence(target - 3, { name: 'Peer' }) });
      await bus.publish(channel, { origin: 'peer', data: presence(target - 2, null) });
      first.receive(owner.socket, presence(1, { name: 'Owner' }));
      first.receive(claimant.socket, presence(1, { name: 'Claim' }));

      // What y-protocols does on each instance once the owner has been silent for 30 s.
      removeAwarenessStates(second['awareness'], [ID], 'timeout');
      removeAwarenessStates(first['awareness'], [ID], 'timeout');

      for (const watcher of watchers) {
        const claims = entriesIn(watcher.received).filter((e) => e.json.includes('Claim'));
        expect(claims.map((e) => e.clock)).toEqual(fits ? [target] : []);
      }
      expect(first['awareness'].getStates().has(ID)).toBe(fits);
      expect(second['awareness'].getStates().has(ID)).toBe(fits);
      expect(events.filter((e) => e.event === 'awareness_rejected' && e.source === 'bus')).toEqual(
        [],
      );
      first.leave(claimant.socket);
      expect(second['awareness'].getStates().has(ID)).toBe(false);
      await Promise.all([first.close(), second.close()]);
    });
  }
});
