# T04 spike: WebSocket gateway on Vercel with Redis fan-out

Issue #4. It tests ADR-003: a stateless WebSocket gateway on Vercel Functions (Hobby, Fluid compute) that fans out through Upstash Redis pub/sub.

**Outcome: ADR-003 is accepted with adjustments.**

On a real Vercel preview (Hobby, Fluid compute, function in `iad1`, Upstash `iad1`):
- Cross-instance fan-out through Redis delivered 100% of messages with no duplicates, across 2 or 3 instances per run.
- The server-initiated `close(4000, 'rotate')` arrived at 280.0 s and the reconnect worked, **as long as the socket carried traffic**.

A socket left **idle** is never rotated. Instead it goes silently dead: the client sees no close frame and no FIN, so its socket stays `OPEN` but nothing reaches the server. The client must therefore send a heartbeat and detect a dead socket (see [Decision](#decision)). The Upstash quota needs a mitigation before real use.

## What was built

| Piece | Where |
|---|---|
| Bus interface, in-process bus, Redis bus (`ioredis`, one publisher and one subscriber connection per instance, one SUBSCRIBE per room per instance) | `apps/api/src/sync/bus.ts` |
| Relay gateway at `/api/sync/:room`: relays to local peers directly and to other instances through the bus, skips its own echo by instance id, rotates connections with `close(4000, 'rotate')` at 280 s, 1 MB frame limit (ADR-007), rooms must already be normalized board slugs (`normalizeBoardName`), receivers with more than 4 MB unsent are closed with 1013, `x-nook-instance` response header for measurement, JSON logs (`ws_connect`, `ws_disconnect` with code) | `apps/api/src/sync/gateway.ts` |
| Vercel function: exports a Node `http.Server` that Vercel forwards the upgrade to. Emitted as `functions/api/sync.func` with `maxDuration: 300`, routed before the REST catch-all. **Preview and local builds only.** Production builds (`VERCEL_ENV=production`) leave it out until #19 adds rate limits, because an open relay would let anyone burn the shared Upstash quota. (#19 added rate limits; the gate stays until #52 and #36 land, see ADR-003.) | `apps/api/src/vercel-sync.ts`, `scripts/vercel-output.mjs`, `scripts/vercel-output-plan.mjs` |
| Local dev: same gateway attached to the Hono dev server. The Vite dev/preview proxy already forwards `ws` | `apps/api/src/server.ts` |
| Load and rotate harness | `apps/api/src/spike/*`, `scripts/spike-ws.ts` (`pnpm spike:ws`) |

The gateway relays opaque frames. y-protocols sync, persistence and board lookup come in later tasks. The channel is `room:<slug>` for now. ADR-003's `board:<id>` needs the boards table (T03). (#19 replaced the relay with y-protocols sync, persistence and `board:<id>` channels. The harness now sends probes as awareness frames and liveness checks as heartbeats, and needs an existing board: `--board <slug>`.)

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

Preview `nook-8z9wvlotq-ali-kazmi-s-projects.vercel.app` (draft PR #43, Deployment Protection bypassed with the automation secret). The client was a laptop whose requests entered Vercel at the **`bom1` (Mumbai) edge**. The function and Upstash both run in **`iad1`** (`x-vercel-id: bom1::iad1::…`).

Fan-out, `pnpm spike:ws <preview> --runs 3`, with N = 20 and M = 20 (7,600 expected deliveries per run):

| Run | Connected | Instances (sockets each) | Delivered / expected | Duplicates | Latency P50 / P95 / max | Connect P50 / P95 |
|---|---|---|---|---|---|---|
| 1 | 20/20 | 2 (10, 10) | 7,600 / 7,600 (100%) | 0 | 299 / 401 / 545 ms | 1,098 / 1,188 ms |
| 2 | 20/20 | 3 (7, 8, 5) | 7,600 / 7,600 (100%) | 0 | 266 / 357 / 542 ms | 822 / 912 ms |
| 3 | 20/20 | 2 (8, 12) | 7,600 / 7,600 (100%) | 0 | 265 / 355 / 536 ms | 827 / 873 ms |

**Latency is almost all geography, not the gateway.**
- Each message crosses `bom1`↔`iad1` twice: sender → edge → function, then function → edge → receiver.
- As a baseline, plain `GET /api/health` on a warm TLS connection had a 280–500 ms time to first byte from the same laptop. TCP to the edge took ~25 ms, so nearly all of that is the `bom1`↔`iad1` leg.
- Locally, the gateway plus Redis adds under 10 ms at P95.
- The "P95 < 150 ms from the same region" criterion couldn't be measured from this client, so it stays open. Pinning regions (#29) doesn't change this, because Redis and Neon are in `iad1` too. Users far from `iad1` will see a ~250 ms cursor lag.
- Connect time (~0.8–1.1 s) is TCP + TLS + upgrade over the same long leg.

**Instance spread:** a single room was split over 2 or 3 instances in every run. So you can't assume one instance per board, and Redis fan-out is needed in practice, not just in theory.

Rotation and liveness (`--runs 0 --rotate`, one held socket plus a watcher socket in the same room):

| Scenario | Held socket | Result |
|---|---|---|
| Probed: one message + one ping every 10 s | `close(4000, 'rotate')` at **279,975 ms** | 27/27 probes and 27/27 pongs answered until rotation. Reconnect took **734 ms**, and a message on the new socket reached a fresh peer. |
| Idle, first run (coordinator's original run, 330 s timeout) | no close event within 330 s | Inconclusive on its own: the harness only waited for a close. |
| Idle, rerun with a 420 s timeout | no close event within 420 s | Same: no 4000, and no close at Vercel's 300 s limit either. |
| Idle for 330 s, then probe | client `readyState` still `OPEN` | The probe never reached the watcher, and the ping got no pong within 15 s. **The connection was dead without the client knowing.** |

The first preview run's `closeCode: null` was not a harness crash. The socket opened and was held idle, and the server never closed it in a way the client could see. The most likely cause: with no traffic, the Fluid instance isn't running the gateway's timers, so the 280 s rotate never fires. When the platform then reclaims the function at its duration limit, nothing propagates a close to the client. The probed run shows timers and rotation work normally while the connection carries traffic. **This root cause is a hypothesis.** Vercel runtime logs for the idle socket (whether `ws_disconnect` was ever logged, and when) could confirm it. The run doesn't show it.

The harness now records this timeline (probes, pongs, watcher close). It also waits for the watcher's own close before terminating it. Before, a 1006 from the harness's own `terminate()` was being reported as the watcher's close code.

## Upstash quota estimate

Upstash free tier: **500K commands per month**, 10 GB bandwidth, 250 MB data (upstash.com/pricing/redis, checked 2026-12-15). Pay-as-you-go is $0.20 per 100K commands. The model is `apps/api/src/spike/quota.ts` and it is unit tested.

**Billing, measured on the preview.**
- The Upstash console went from about 0 to **~1.3K commands (Reads 1,251, Writes 0)** after the three fan-out runs.
- Those runs made 3 × 400 = 1,200 PUBLISHes. The remainder is SUBSCRIBE/UNSUBSCRIBE and connection setup.
- So Upstash bills each PUBLISH once (counted as a read). It does **not** bill each delivery to a subscribing instance, even though most runs had 2–3 subscribed instances. The model uses `countDeliveries: false`.
- Each SUBSCRIBE and UNSUBSCRIBE also costs one command. The upper bound assumes every connection is on its own instance and reconnects every 280 s. Doc updates: 30 per participant per minute.

One session: **4 participants, 60 minutes, cursors throttled to 15 Hz** on the client.

| Scenario | Awareness PUBLISH | Doc PUBLISH | (UN)SUBSCRIBE | Total | Sessions per free month |
|---|---|---|---|---|---|
| Worst case: cursors always moving, no coalescing | 216,000 | 7,200 | 104 | **223,304** | 2 |
| Gateway coalesces awareness to 10 Hz per board per instance, users on 2 instances | 72,000 | 7,200 | 104 | **79,304** | 6 |
| Same, cursors moving 30% of the time | 64,800 | 7,200 | 104 | **72,104** | 6 |

Note: 30% of 60 Hz is 18 Hz, which is already under the 2-instance coalescing cap (20 Hz), so the third row barely improves on the second. Deliveries add nothing (measured above).

**Conclusion: cursor traffic over Redis doesn't fit the free tier beyond a handful of session-hours a month.** Even coalesced, one 4-person hour costs about 15% of the monthly quota. On pay-as-you-go it costs about $0.15 to $0.45 per such session-hour. Doc updates and connection churn are negligible next to awareness.

Mitigations, in order of payoff:
1. **Skip Redis when a board has only one instance.** Each instance announces itself on the board channel when it joins, and publishes only while at least one other instance has announced. Cost: about 40 lines and a heartbeat (one PUBLISH every ~30 s per instance per board). The preview spread even a single room over 2–3 instances, so expect this to help small boards rather than remove Redis traffic altogether.
2. Coalesce awareness at 10 Hz per board per instance (already planned in ADR-003), batching all local cursor changes into one PUBLISH.
3. Publish awareness only when it changes. Idle cursors send nothing. The client already throttles.

**A second quota risk is unmeasured: Vercel Fluid usage.** Long-lived sockets keep instances alive. Provisioned memory (GB-hours) is billed for as long as any socket is open on an instance, and heartbeats add active CPU. The Hobby limits for both weren't measured. Check the Vercel usage dashboard after a multi-hour session before relying on this at scale.

Mitigation 1 is an engineering change inside the gateway. It needs no product decision. Choosing pay-as-you-go instead (a billing/account action) would be a human decision.

## Decision

**ADR-003: Accepted with adjustments.** Fan-out and delivery passed on the real platform, so the fallback host isn't needed. The adjustments:

1. **Heartbeat and dead-socket detection are mandatory.** The client sends an app-level heartbeat every 10 s. Browsers can't send WebSocket ping frames, and y-protocols awareness renewal (every 15 s) is too slow to rely on. The gateway answers heartbeats locally and never publishes them to Redis. If no message arrives for 25 s, the client treats the socket as dead, closes it, and reconnects with the normal backoff. This keeps the instance active, which the probed run shows is what makes the 280 s `close(4000)` arrive on time. It also catches silent drops on any network.
2. **Rotation is verified only for sockets that carry traffic.** With the heartbeat, every Nook socket carries traffic, so in practice that covers all of them. The verifying test is `pnpm spike:ws <preview> --runs 0 --rotate`, which probes every 10 s by default. Re-run it once the real sync provider and heartbeat ship.
3. **The Upstash quota is a known limit.** Cursor traffic must be coalesced (ADR-003 risk mitigation) and should skip Redis on single-instance boards (#36) before any real usage. Moving to pay-as-you-go is a human billing decision, not needed for development.
4. **Latency depends on distance to `iad1`.** It is ~250–300 ms P50 from South Asia. It's acceptable for MVP collaboration, but it isn't the PRD's "near-instant" for distant users. Same-region latency is still to be measured.

## How to run on a preview

1. Push the branch. Vercel builds a preview; find its URL on the PR or with `vercel ls`.
2. If Deployment Protection is on, export `VERCEL_AUTOMATION_BYPASS_SECRET` (Project → Settings → Deployment Protection → Protection Bypass for Automation).
3. Fan-out: `pnpm spike:ws https://<preview-host> --board <existing-slug> --runs 3`. Since #19 the board must exist, and the gateway allows 60 connections per IP per minute, so space out runs of 20 clients.
4. Rotation: `pnpm spike:ws https://<preview-host> --board <existing-slug> --runs 0 --rotate`. This takes ~5 minutes. Add `--rotate-probe 0` to hold the socket idle instead of probing every 10 s.
5. Compare the Upstash console's command count before and after.
