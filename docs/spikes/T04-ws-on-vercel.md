# T04 spike: WebSocket gateway on Vercel with Redis fan-out

Issue #4. It tests ADR-003: a stateless WebSocket gateway on Vercel Functions (Hobby, Fluid compute) that fans out through Upstash Redis pub/sub.

**Status: the code and local measurements are done. The preview-deployment measurements are still to come.** The builder can't deploy, so the preview run happens after the branch is pushed and Vercel builds its preview (see [How to run on a preview](#how-to-run-on-a-preview)). ADR-003 stays *Accepted, pending T04* until those numbers are in this file.

## What was built

| Piece | Where |
|---|---|
| Bus interface, in-process bus, Redis bus (`ioredis`, one publisher and one subscriber connection per instance, one SUBSCRIBE per room per instance) | `apps/api/src/sync/bus.ts` |
| Relay gateway at `/api/sync/:room`: relays to local peers directly and to other instances through the bus, skips its own echo by instance id, rotates connections with `close(4000, 'rotate')` at 280 s, 1 MB frame limit (ADR-007), `x-nook-instance` response header for measurement, JSON logs (`ws_connect`, `ws_disconnect` with code) | `apps/api/src/sync/gateway.ts` |
| Vercel function: exports a Node `http.Server` that Vercel forwards the upgrade to. Emitted as `functions/api/sync.func` with `maxDuration: 300`, routed before the REST catch-all | `apps/api/src/vercel-sync.ts`, `scripts/vercel-output.mjs` |
| Local dev: same gateway attached to the Hono dev server. The Vite dev/preview proxy already forwards `ws` | `apps/api/src/server.ts` |
| Load and rotate harness | `apps/api/src/spike/*`, `scripts/spike-ws.ts` (`pnpm spike:ws`) |

The gateway relays opaque frames. y-protocols sync, persistence and board lookup come in later tasks. The channel is `room:<slug>` for now. ADR-003's `board:<id>` needs the boards table (T03).

## Method

`pnpm spike:ws <base-url>` opens **N = 20** sockets in one fresh room. Each socket is its own TCP/TLS connection, so the platform is free to spread them over instances. Every socket sends **M = 20** timestamped probes, 100 ms apart. Every other socket must receive each probe exactly once, so expected = N·(N−1)·M = 7,600 deliveries per run. Latency is receive time minus send time, both on the same machine's clock, so it covers client → gateway → (Redis →) gateway → client one way. The script also reports upgrade (connect) time and how the connections spread over instances, using the `x-nook-instance` header.

`--rotate` holds one socket open until the server closes it. It records the close code, reason and connected time, reconnects immediately (as the client will on 4000), and checks that a message sent on the new socket reaches a fresh peer.

## Results

### Local (MacBook, `pnpm --filter @nook/api start`, Redis 7 in Docker)

| Run | Bus | Connected | Instances | Delivered / expected | Duplicates | Latency P50 / P95 / max | Connect P50 / P95 |
|---|---|---|---|---|---|---|---|
| 1 | Redis | 20/20 | 1 | 7,600 / 7,600 (100%) | 0 | 5 / 9 / 13 ms | 11 / 11 ms |
| 2 | Redis | 20/20 | 1 | 7,600 / 7,600 (100%) | 0 | 4 / 8 / 10 ms | 5 / 5 ms |

The esbuild bundle that Vercel runs (`.vercel/output/functions/api/sync.func/index.mjs`) was also served locally as a plain `http.Server`. With 10 clients × 5 messages it delivered 450/450, with P95 3 ms.

Cross-instance fan-out through real Redis (two gateways, two Redis connection pairs) is covered by `apps/api/src/sync/gateway.test.ts`. That test runs whenever `REDIS_URL` points at a local Redis, including CI's service container. Rotation (4000 → reconnect → delivery) is covered by `apps/api/src/spike/runners.test.ts` with a shortened interval.

### Vercel preview

*Pending: fill in from `pnpm spike:ws <preview-url> --runs 3 --rotate`.*

| Run | Connected | Instances | Delivered / expected | Duplicates | Latency P50 / P95 | Connect P50 / P95 |
|---|---|---|---|---|---|---|
| 1 | | | | | | |
| 2 | | | | | | |
| 3 | | | | | | |

Rotate: close code ___, reason ___, connected ___ s, reconnect ___ ms, delivered after reconnect ___.

Pass criteria (ADR-003 is accepted if all hold): delivery 100% with 0 duplicates in every run, P95 latency under 150 ms from the same region, the upgrade succeeds through Vercel routing on `/api/sync/:room`, and the server-initiated 4000 arrives before the platform's 300 s cut-off and is followed by a working reconnect. If the platform kills the socket first (1006 before 280 s), lower `DEFAULT_ROTATE_AFTER_MS` and record why.

## Upstash quota estimate

Upstash free tier: **500K commands per month**, 10 GB bandwidth, 250 MB data (upstash.com/pricing/redis, checked 2026-12-15). Pay-as-you-go is $0.20 per 100K commands. The model is `apps/api/src/spike/quota.ts` and it is unit tested. Assumptions: each PUBLISH costs one command, and each SUBSCRIBE and UNSUBSCRIBE costs one. The upper bound assumes every connection is on its own instance and reconnects every 280 s. Doc updates: 30 per participant per minute.

One session: **4 participants, 60 minutes, cursors throttled to 15 Hz** on the client.

| Scenario | Awareness PUBLISH | Doc PUBLISH | (UN)SUBSCRIBE | Total | Sessions per free month |
|---|---|---|---|---|---|
| Worst case: cursors always moving, no coalescing | 216,000 | 7,200 | 104 | **223,304** | 2 |
| Gateway coalesces awareness to 10 Hz per board per instance, users on 2 instances | 72,000 | 7,200 | 104 | **79,304** | 6 |
| Same, cursors moving 30% of the time | 64,800 | 7,200 | 104 | **72,104** | 6 |

Note: the 2-instance coalescing cap (20 Hz) is already lower than 30% of 60 Hz (18 Hz), so the third row barely improves on the second. If Upstash also bills each message *delivered* to a subscribing instance (its docs don't say), multiply the PUBLISH columns by the number of subscribed instances. The preview run can settle this by comparing the console's command count before and after a run with a known number of publishes.

**Conclusion: cursor traffic over Redis doesn't fit the free tier beyond a handful of session-hours a month.** Even coalesced, one 4-person hour costs about 15% of the monthly quota. On pay-as-you-go it costs about $0.15 to $0.45 per such session-hour. Doc updates and connection churn are negligible next to awareness.

Mitigations, in order of payoff:
1. **Skip Redis when a board has only one instance.** With Fluid compute, a 4-person board usually lands on one instance. Each instance can announce itself on the board channel when it joins, and publish only while at least one other instance has announced. That makes the common case cost close to zero commands. Cost: about 40 lines and a heartbeat (one PUBLISH every ~30 s per instance per board).
2. Coalesce awareness at 10 Hz per board per instance (already planned in ADR-003), batching all local cursor changes into one PUBLISH.
3. Publish awareness only when it changes. Idle cursors send nothing. The client already throttles.

Mitigation 1 is an engineering change inside the gateway. It needs no product decision. Choosing pay-as-you-go instead (a billing/account action) would be a human decision.

## How to run on a preview

1. Push the branch. Vercel builds a preview; find its URL on the PR or with `vercel ls`.
2. If Deployment Protection is on, export `VERCEL_AUTOMATION_BYPASS_SECRET` (Project → Settings → Deployment Protection → Protection Bypass for Automation).
3. `pnpm spike:ws https://<preview-host> --runs 3 --rotate` (takes about 5 minutes because of the rotate check).
4. Note the Upstash command count in the console before and after, to check how commands are counted.
5. Paste the JSON lines into the tables above, and set ADR-003 to Accepted (or Superseded, per its fallback).
