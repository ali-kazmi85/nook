# Performance (PRD §5.1, §10)

Measured on 2026-12-19 for #27, against production commit `715937f` (load and bundle)
and a local build of the same code (board load, sync latency, frame rate). Every target
is met. The specs that took the local numbers run in CI's `perf` project and fail the
build if a target is missed again.

## Results

| Metric (PRD) | Target | Measured | Where |
|---|---|---|---|
| Initial load (§5.1) | < 3 s on broadband | **0.53–0.63 s** to a typeable landing page (production, 5 cold visits, 4x CPU throttle: 0.56–0.63 s); 0.31 s locally (0.45 s at 3x CPU) | production, read-only; `load.perf.spec.ts` |
| JS bundle budget (§5.1, CI) | in place | landing page **99.3 KB** of 120 KB gzipped; board page **261.0 KB** of 300 KB | `scripts/bundle-budget.mjs`, every build |
| Board load, 500 objects (§5.1) | < 2 s | **0.92 s** from navigation start to the board Live and drawn (1.12 s at 3x CPU) | local, `load.perf.spec.ts` |
| Sync latency P95 (§5.1, §10) | < 200 ms | **P95 66–101 ms**, P50 59–66 ms, over 60 updates with 40 ms round trips on each side | local, `syncLatency.perf.spec.ts` |
| Canvas interaction, 1,000 objects (§5.1) | 60 FPS | **60 FPS** panning with all on screen and at 50% (CI's last main run, and locally unthrottled); 44.6 FPS at 3x CPU throttle, against the spec's 30 FPS floor | `canvas.perf.spec.ts` |
| Remote change while 430 strokes are on screen | no long task | longest task **0 ms** | `remoteUpdate.perf.spec.ts` |

The broadband link everywhere is Lighthouse's desktop profile: 10 Mbit/s down, 5 Mbit/s
up, 40 ms round trips, with an empty cache (`BROADBAND` in `apps/web/e2e/perfBoard.ts`).
Local runs throttle the CPU 3x by default to approach CI's slower runners
(`PERF_CPU_THROTTLE`, as in the frame-rate spec); CI runs unthrottled. Ranges are
across runs on an M-series Mac with another agent's tests running on the same machine.

## How each number was taken

**Initial load.** Production was measured with read-only page loads only. Five cold
visits in new Chromium contexts on the broadband link, timed from navigation start to
the landing page's board-name field being visible. First contentful paint came at
0.46–0.72 s and the load event at 0.42–0.66 s. The page downloads 105 KB of JS (the
entry chunk: React, React DOM, zod and the landing page). The same probe opened a board
URL with the boards API and sync socket answered locally, so nothing reached production's
API or gateway. The empty board's canvas showed at 1.01–1.04 s (1.07–1.56 s at 4x CPU),
after 278 KB of JS. `load.perf.spec.ts` checks the landing page against the 3 s target
on every CI run (median of three cold visits after one warm-up).

**Board load.** A board of 500 stored objects (a quarter each of notes, labeled
rectangles, arrows and 60-point pen strokes; `seedObjects`) is opened by a first-time
visitor on the broadband link. The clock runs from navigation start to the frame after
the top bar turns Live, by which point the doc holds all 500 objects. So it includes the
app's own load, the board lookup, the socket upgrade and the sync. Median of three
visits. The local preview server sends JS uncompressed (865 KB, against 278 KB gzipped in
production), so the download share of this number is about 0.45 s higher than in
production.

**Sync latency.** This is not measured between two production clients: test clients
must not write to production. It is measured locally instead. Two participants, each in
their own browser context, are on the local gateway. Every board socket frame is delayed
by 20 ms each way (a 40 ms round trip per participant; Chromium's network emulation paces
WebSocket bytes but adds no latency to their frames). The gateway stores each update in
Postgres 17 and fans it out through Redis 7 before relaying it, as in production. One
participant adds a note; the sample ends at the first animation frame in which the
other's doc holds it. Clocks are the same machine's.

What this leaves out of production:

- Neon's insert time from the function (the gateway awaits it before relaying, ADR-004).
- Upstash's publish round trip.
- Real round trips, which from the T04 spike's far-away client (`bom1` to `iad1`) were
  about 270 ms on their own.

Production's server side of the path is logged per update as `doc_update.sync_latency_ms`
(receive to broadcast). Clients far from `iad1` add their own round trips on top of
that.

**Frame rate.** Unchanged since #10 and #177: see `canvas.perf.spec.ts` and
`remoteUpdate.perf.spec.ts`. CI renders in software, and its FPS varies between runs
(29–60 FPS have been seen).

## Bundle budget

`scripts/bundle-budget.mjs` sets, for each route, the gzipped JS it loads before it can
render. That is the entry chunk and its static imports, plus the route's lazy chunk and
its static imports, each file counted once:

| Route | Budget | Now |
|---|---|---|
| Landing page | 120 KB | 99.3 KB |
| Board page | 300 KB | 261.0 KB |

The web build's Vite plugin checks every production build against these budgets, and
fails the build when a route is over or its chunk can't be found. So it runs:

- in `pnpm check` (`apps/web/src/bundleBudget.test.ts` builds the app in memory),
- in CI's e2e step, which builds the app,
- on Vercel, so an oversized build doesn't deploy.

Raising a budget is a deliberate one-line change in that file.

## What the client reports (`/api/metrics`)

Each tab sends `navigator.sendBeacon('/api/metrics', …)` with its numbers, zod-checked
by `clientMetricsSchema` in `packages/shared`:

- `loadMs`: navigation start to Live, sent only when the tab was opened on the board.
- `syncMs`: socket open to sync step 2, one sample per connection.
- `reconnects`: connections after the board's first.

The first sync goes out at once. Later ones are batched until the tab is hidden or
closed, the board closes, or 20 samples have built up. Dev builds log the same numbers to
the console instead.

The API logs each beacon as `client_metrics` (`load_ms`, `sync_ms`, `reconnects`) and
stores nothing. It never logs the board, path or address. Beacons are capped at 1 KB and
limited to 60 a minute per IP in each instance's memory (not Redis, so telemetry spends
no Upstash commands). Bad JSON or a bad shape gets 400, other content types 415, larger
bodies 413, and too many 429.

## Largest remaining costs (not regressions)

- **The board waterfall.** A board opened by link loads its code (HTML, then the entry,
  then the board chunk), then looks the board up (`GET /api/boards/:slug`), then opens
  the socket. Each step waits for the one before. Starting the lookup from the entry
  chunk, in parallel with the board chunk, would save one API round trip per direct
  board open. All targets are met with room to spare, so this is a follow-up, not part
  of #27.
- **zod in the entry chunk.** The landing page parses the boards API's responses with
  the shared schemas, which puts zod (about 15 KB gzipped) in the entry. The landing page
  is still 5x under its load target.
