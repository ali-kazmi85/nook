# Nook architecture

## System overview

```
 Browser (apps/web)                         Vercel (single project, Hobby)                 Data
 ┌──────────────────────────┐   HTTPS   ┌───────────────────────────────┐
 │ React + react-konva      │──────────▶│ /api/*  Hono (Node functions) │──┐
 │ Y.Doc  ◀─▶ y-indexeddb   │           │  boards: resolve/create/meta  │  │   ┌──────────────────┐
 │ Awareness (presence)     │   WSS     ├───────────────────────────────┤  ├──▶│ Neon Postgres    │
 │ SyncProvider (reconnect) │◀─────────▶│ /api/sync/:slug  WS gateway   │──┤   │ boards           │
 └──────────────────────────┘           │  y-protocols sync+awareness   │  │   │ board_updates    │
                                        │  (many instances, no affinity)│  │   │ board_snapshots  │
                                        └──────────────┬────────────────┘  │   └──────────────────┘
                                                       │ pub/sub           │   ┌──────────────────┐
                                                       └───────────────────┴──▶│ Upstash Redis    │
                                                                               │ board:<id> chans │
                                                                               │ rate-limit keys  │
                                                                               └──────────────────┘
```

PRD §6.1 component mapping: Web Client = `apps/web`. Application API and Realtime Gateway = `apps/api`, deployed as separate Vercel functions so they scale independently. Persistence Layer = Neon. Object Storage isn't needed until image upload (post-MVP; that will use Vercel Blob).

## Decision records

### ADR-001: Custom canvas on Konva, not tldraw. *Accepted*
tldraw needs a paid license for production and fights the bespoke "warm paper" design. Konva (`react-konva`) gives full visual control and good performance (layer caching, hit graphs). Cost: we build selection, transforms, tools and export ourselves. The backlog breaks this into small tasks.

### ADR-002: Yjs CRDT is the board document. *Accepted*
- One `Y.Doc` per board. `doc.getMap('objects')`: `id -> Y.Map` of props. `doc.getMap('meta')`: title and similar.
- Each object is a `Y.Map` (`type, x, y, w, h, rotation, z, color, ...`). Text content is a `Y.Text`. Stroke points are a flat number array (immutable once the stroke is committed). **Amended by #15:** a stroke drawn with a pressure-sensing pen also has `pressure`, one 0–1 value per point, which is just as immutable; strokes from a mouse, finger or trackpad have none. **Amended by #16:** an object's `type` is fixed, except that a `rect` and an `ellipse` (identical props) may switch `type` in place, only through the `setShapeKind` helper; `updateObject` still refuses `type`.
- Concurrent edits to **different** properties of the same object both survive. Concurrent edits to the **same** property resolve deterministically: Yjs orders by client id, every client converges, and nothing is silently dropped mid-sync. Concurrent text edits merge per character. This satisfies RT-09. The UI also shows "X is editing" on objects others have selected (RT-05), which reduces same-property collisions.
- Z-order uses a fractional index string (`fractional-indexing`), so two concurrent "bring to front" operations never collide.
- Object ids are client-generated `nanoid`s. Yjs updates are idempotent, so a re-sent update cannot duplicate an object (PRD 5.3, AC-07).
- The PRD's suggested `BoardObject` table is **intentionally not used**. The objects live inside the Yjs doc, and storing them twice would create two sources of truth. `board_updates` plays the role of the PRD's `BoardOperation`.

### ADR-003: Stateless WebSocket gateway on Vercel Functions with Redis fan-out. *Accepted with adjustments (T04 spike, see `docs/spikes/T04-ws-on-vercel.md`)*
Vercel Hobby constraints: WebSockets are supported on Fluid Compute, but connections are **closed at 300 s**, and a reconnect or a second participant can land on a **different instance**.
Design:
1. The client connects to `wss://<host>/api/sync/<slug>`. The gateway subscribes to the Redis channel `board:<id>` *before* loading state.
2. Load = latest `board_snapshots.state` + all `board_updates` after it, merged with `Y.mergeUpdates`. The gateway answers the y-protocols sync step 1/2. The client sends its missing updates back, which covers offline edits.
3. Each inbound doc update is size-checked, **appended to `board_updates` (await the insert)**, then published to Redis and broadcast to local sockets. A persisted update is an acknowledged update. If the insert fails, close the socket with an error code; the client re-syncs on reconnect.
4. Awareness (cursors, selection, name, color) is relayed through Redis only. It is never written to Postgres. Remote awareness states time out after 30 s (y-protocols default), so departed users disappear (AC-05).
5. The server sends a `close(4000, 'rotate')` at ~280 s, so the reconnect is clean, not abrupt. The client reconnects immediately on 4000, and with exponential backoff and jitter (max 10 s) on other closes.
6. Redis is optional in dev: an in-process `EventEmitter` bus is used when `REDIS_URL` is unset.
7. **Heartbeat (added by T04).** An idle socket on Vercel isn't rotated. It goes silently dead: no close frame, `readyState` stays `OPEN`, and nothing is delivered. So the client sends an app-level heartbeat every 10 s, and the gateway answers it locally without publishing to Redis. If nothing arrives for 25 s, the client closes the socket and reconnects with the normal backoff. With traffic flowing, the 280 s `close(4000)` arrived on time and the reconnect worked.
Risks the T04 spike must measure: Upstash free-tier command quota under cursor traffic (mitigation: client throttles awareness to 15 Hz, gateway coalesces per board at 10 Hz), and connection-upgrade latency. **Fallback** if the spike fails: move only the gateway to an always-on host (Fly.io or Render free tier), with the same code and the same Neon/Redis. The web and API stay on Vercel.

T04 results on a Vercel preview:
- Delivery: 100%, 0 duplicates, 3 runs × 7,600 deliveries. A single room was spread over 2–3 instances, so Redis fan-out is required in practice.
- Latency: P50 ~270 ms, measured from a `bom1` client to the `iad1` function. That is mostly the two ocean crossings; the gateway itself adds under 10 ms.
- Upstash bills one command per PUBLISH, not per delivery. A 4-person hour with 15 Hz cursors still uses 72K–223K of the 500K monthly free commands, so coalescing and the single-instance skip (#36) are needed before real use.
- The fallback host is not needed.
- The build emits the gateway function only for preview and local builds, not production (`scripts/vercel-output-plan.mjs`, fails closed). #19 added connection and message limits, but that alone doesn't make it production-ready; see the #19 notes below.

Implemented by #19 (`apps/api/src/sync/`):
- **Wire protocol** (`packages/shared/src/sync.ts`): binary frames framed like y-websocket. `0` y-protocols sync (step 1, step 2, update), `1` awareness, `3` query awareness, `4` heartbeat (the client sends `[4]`, the gateway answers `[4]` to that socket only and never publishes it). Upgrade URLs may carry a query string; only the path is matched.
- **Per board, per instance** (`room.ts`): one cached live `Y.Doc` (snapshot + tail, kept current with local and bus updates) and one server `Awareness`. On connect the gateway sends sync step 1 and the known awareness states. Inbound updates go through one queue per room: `applyValidatedUpdate` on the live doc → `appendUpdate` (awaited) → PUBLISH on `board:<id>` → broadcast to the other local sockets. Only the effective diff is stored and relayed, so a re-sent update stores nothing (no duplicates). A rejected update makes the room drop and reload its doc, since the doc may hold it. Updates whose dependencies the server lacks (a clock gap, or a delete of content that neither the server nor the update itself has) get a sync step 1 back (re-sync) instead of a close, without touching the doc; after 3 re-syncs the socket is closed. Reloads of a room's doc are shared by everyone waiting and spaced at least 1 s apart. A failure inside the update queue is logged and closes only that socket; the queue keeps going. Disconnects remove that socket's awareness states everywhere at once. The room is torn down when its last local socket leaves and its queue has drained.
- **Close codes** (`SyncCloseCode`): 4000 rotate, 4400 invalid message, 4422 update rejected (reason: the `DocUpdateError`), 4429 rate limited, 4500 persist failed, 4503 load failed, 1009 too large, 1013 slow consumer.
- **Unpersisted state can be served.** An update is applied to the live doc before its insert commits, so a sync step 2 sent during that window can include it. If the insert then fails, the room reloads from Postgres and the sender is closed with 4500. A client that already received the update keeps it and sends it back on its next sync (the gateway sends step 1 on every connect), so it is eventually persisted rather than lost. Broadcasts and PUBLISHes only ever carry persisted updates.
- **Presence** is checked before it is relayed: every awareness state must parse with `presenceStateSchema` (`packages/shared/src/presence.ts`, known fields typed, at most 128 KB of JSON), and a socket can't announce a client id another socket on the instance already owns. Entries that fail either check are dropped and logged (`awareness_rejected`); the rest of the frame is relayed, and the socket stays open. Presence problems never cost a socket its doc sync. Ownership ends only when the owning socket removes the state, disconnects, or the state times out; a removal relayed from another instance doesn't end it.
- **Lone instances skip Redis (#36).** Every PUBLISH reports how many subscribers received it. When only the instance itself did, it stops publishing doc updates and presence for that board, apart from one probe frame every 10 s (in case it missed a newcomer, e.g. while its Redis subscriber reconnected). A room announces itself on `board:<id>` with a bus-only `hello` once subscribed. Every instance serving the board answers with a `welcome` addressed to it, carrying the presence of its own sockets, and publishes again from that moment. The newcomer loads the board only after all the welcomes it expects arrived (or after 1 s), so anything a lone instance stored without publishing is already in Postgres by then. A receiver count that predates a hello is ignored. While its subscriber reconnects, the Redis bus counts itself as a receiver anyway, so a peer never looks like nobody. Bus-only frames (`0x70` hello, `0x71` welcome) never reach clients.
- **Admission**: normalized slug (400), at most 8 open sockets per IP per instance (429), connection rate limit (429), board must exist (404). The upgrade never creates boards; that's the boards API (#6).
- **Still preview-only.** The limits are per connection or per instance, and every awareness frame is an Upstash PUBLISH. A few hundred sockets spread over instances could exhaust the shared monthly quota in minutes, and no production client connects yet (#20, #46). This matches the T04 conclusion that cursor traffic must be coalesced and single-instance boards must skip Redis before real use. The production gate is lifted only once awareness coalescing (#52), the single-instance PUBLISH skip (#36) and a cross-instance cap on concurrent sockets per IP exist.

### ADR-004: Persistence: append-only update log plus snapshots. *Accepted*
Tables (Drizzle, Neon):
- `boards(id uuid pk, slug text unique, display_name text, created_at, updated_at, last_seq bigint)`
- `board_updates(seq bigserial pk, board_id uuid fk, update bytea, origin text, created_at)`, index `(board_id, seq)`
- `board_snapshots(board_id uuid pk, state bytea, upto_seq bigint, updated_at)`
Compaction: when a board has more than 500 updates since its last snapshot (amended by #19: or when those updates add up to 4 MB, so a few large pastes don't leave a big tail to replay on every load), the gateway (or a Vercel Schedule) merges them into a new snapshot and deletes the compacted rows **in one transaction**. Snapshot and tail are both durable, so a server restart loses nothing (AC-09). Incremental writes satisfy PRD 4.5.
Concurrency (T03): appends and compaction both take `SELECT … FOR UPDATE` on the board row. `bigserial` assigns a seq before commit, so without the lock an append could take seq N, a compaction could snapshot `upto_seq > N`, and N would then commit below the snapshot and never be loaded. The trade-off is accepted: appends to one board are serialized (different boards are not). Don't remove the lock for throughput. Loads read the snapshot and the tail in one `REPEATABLE READ` transaction, so a compaction committing mid-load can't hide rows.

### ADR-005: Undo is per participant. *Accepted* (PRD open decision 4)
`Y.UndoManager` tracks only `LOCAL_ORIGIN` transactions. Undo never reverts someone else's work. Capture timeout: 500 ms, so a drag is one undo step.

### ADR-006: Board naming and lifecycle. *Accepted* (PRD open decisions 1 and 2)
- Input: 1–60 characters (Unicode code points, combining marks included) after canonicalizing and trimming. Normalize: Unicode NFKC → lowercase → strip default-ignorable characters (ZWNJ/ZWJ included, #48) → drop U+0307 (dot above) on `i` → NFKC again → trim → drop combining marks that aren't attached to a letter or number → runs of anything that isn't a letter, combining mark or number (`[^\p{L}\p{M}\p{N}]+`) become `-` → strip leading/trailing `-`. Example: `"  Design Sync "` → `design-sync`, `"हिन्दी टीम"` → `हिन्दी-टीम`. If the result is empty, reject it. The slug is idempotent: normalizing a slug returns it unchanged (the WS gateway relies on this).
- Amended (#37): combining marks (`\p{M}`) are part of words. The original rule treated them as separators, which split Devanagari, Thai, Arabic-with-harakat and similar scripts into fragments (`"हिन्दी"` → `ह-न-द`) and made unrelated names collide (`"हिन्दी"` and `"ह न द"` were the same board). Allowing marks needs these extra rules:
  - **Renormalize after case folding.** Lowercasing can leave sequences that aren't normalized (`"İ\u0301"` → `i` + U+0307 + U+0301, `"Ά\u0345"`), so NFKC runs again. Without this step, the output isn't idempotent, and canonically equivalent names become different boards.
  - **Invisible characters never change a slug.** Characters with `Default_Ignorable_Code_Point` are stripped: variation selectors (U+FE00–FE0F, U+E0100–E01EF), CGJ (U+034F), Mongolian FVS, soft hyphen, zero-width space, BOM, and bidi controls. Otherwise a mark that renders as nothing could stay attached to a letter, so `"design\uFE0Fsync"` would look like `designsync` but be a different board (a lookalike-link risk). The behavior changes for zero-width space and bidi controls: they used to become `-` and now join the letters around them (`"design\u200Bsync"` → `designsync`, which matches how it looks). Visible enclosing marks stay, so the keycap `"1\uFE0F\u20E3"` → `1⃣`, which is not the same board as `1`.
  - **ZWNJ (U+200C) and ZWJ (U+200D) are stripped too (amended by #48).** Until #48 they stayed separators (`"a\u200Cb"` → `a-b`), which split Persian and some Indic words in two (`"می\u200Cخواهم"` → `می-خواهم`). Now they are removed like every other default-ignorable character: `"می\u200Cخواهم"` → `میخواهم`, `"क्\u200Dष"` → `क्ष`. Typing a name with or without the joiner reaches the same board, and a slug never contains an invisible character. Accepted trade-off: names that differ only by a joiner share a board. Emoji ZWJ sequences are unaffected in practice: emoji aren't letters, so `"👩\u200D💻 team"` → `team` and an emoji-only name is still rejected. Display names (ADR-007) keep ZWJ so emoji sequences render.
  - **Orphaned marks are dropped.** A mark at the start or right after a separator is removed, so a slug never starts a word with a dangling accent. A name made only of marks (`"\u0301\u0301"`) or of marks and punctuation is still rejected as having no letters or numbers.
  - **The dot above on `i` is dropped.** `İ` lowercases to `i` + U+0307. The fold removes U+0307 from any `i` (in NFD, so it also catches `"Ị\u0307"`, where a lower-class mark sits between them). This makes `"İstanbul"`, `"İSTANBUL"` and `"istanbul"` the same board. Lowercasing is meant to make capitalization irrelevant, and a dot on an `i` is invisible in most fonts, so keeping it would create lookalike boards.
- The slug *is* the normalized name and the URL (`/b/design-sync`). DB ids never appear in URLs.
- `display_name` keeps the first creator's casing for the title.
- No minimum complexity is enforced. The landing page warns users instead ("pick something hard to guess for private work").
- Boards persist indefinitely in MVP. Expiry is post-MVP.

### ADR-007: Limits and abuse protection. *Accepted* (PRD open decision 3, PRD 5.4)
- Max 5,000 objects per board. Max 2,000 points per stroke. Max 10,000 characters of text per object.
- WebSocket message size limit: 1 MB. Snapshot size limit: 20 MB (a board over this becomes read-only, with a toast).
- Rate limits (Redis sliding window, keyed by IP): board creation 20/min, WS connections 60/min, REST 120/min.
- Amended (#19): each WebSocket connection also has an inbound budget (token buckets): 400 frames burst / 200 per second, 8 MB burst / 2 MB per second, and for awareness frames 30 burst / 20 per second, because every awareness frame is a Redis PUBLISH and clients throttle cursors to 15 Hz. Over budget closes with 4429. Each IP may also hold at most 8 open sockets per gateway instance. If Redis errors (Upstash also errors once its quota is exhausted), the connection limit falls back to an in-process limit per instance instead of no limit. On Vercel the client IP comes from `x-forwarded-for`, which Vercel sets; elsewhere from the socket address.
- Amended (#6): the boards REST API (`POST /api/boards`, `GET /api/boards/:slug`) counts every request against the REST limit, and only requests that actually create a board against the creation limit, so joining existing boards never spends it. Looking a board up by name is intended (PRD §6.1 "lookup"; a name is not a credential, PRD 5.4), and the REST limit bounds how fast anyone can probe names. Both limits use Redis with the in-process fallback, and a limiter error fails the request (500) instead of skipping the limit. Over a limit is 429 with `Retry-After` (the window length). Bodies are capped at 4 KB, and every error has the shape `{ error: { code, message } }`.
- Display names: 1–32 characters, sanitized. Text is rendered on canvas, never as HTML.

### ADR-008: Monorepo and deployment. *Accepted* (PRD open decision 7)
A single Vercel project on Hobby. The web app builds to static assets. `apps/api` provides the functions: Hono app for REST, a separate function for the WS gateway. Neon and Upstash come from the Vercel Marketplace, so env vars are injected automatically, and each preview deployment gets a Neon branch. Region: the function region is the same as the Neon region. The Neon project is in `aws-us-east-1`, so every function is pinned to Vercel region `iad1` (#29).

### ADR-009: Vercel deploy via the Build Output API. *Accepted* (refines ADR-008, T01)
ADR-008 still holds: one Vercel project, static web, and functions from `apps/api`. Only the packaging mechanism changes. We don't use zero-config detection of a root `api/` directory. Instead, `pnpm build:vercel` (the `buildCommand` in `vercel.json`) builds the workspaces, and `scripts/vercel-output.mjs` writes `.vercel/output/` (Build Output API v3) itself:
- `static/` is copied from `apps/web/dist`.
- Each function is an esbuild bundle from `apps/api` in `functions/<name>.func/` with its own `.vc-config.json` (`nodejs24.x`, Node launcher). The REST function is `api.func`, which serves `/api/*` through `getRequestListener` from `@hono/node-server`.
- Routes go in `config.json`: filesystem first, then `/api/*` to the function, then a SPA fallback to `index.html`.

Why: Hono 5 dropped the `hono/vercel` adapter. Zero-config `@vercel/node` is also unreliable at compiling TypeScript that it imports from pnpm workspace packages. A pre-bundled function with explicit config deploys deterministically, and `vercel build` can verify it locally.

Consequence: per-function settings belong in that function's `.vc-config.json`, emitted by `scripts/vercel-output.mjs`. This covers regions, `maxDuration`, memory, and the separate WS gateway function from ADR-003/ADR-008. They do **not** go in `vercel.json` `functions`, because Vercel ignores that when a build emits `.vercel/output`. The Neon-matching region (`iad1`, ADR-008) is set as `regions` in every function's `.vc-config.json`.

### ADR-010: Migrations run in the Vercel build. *Accepted* (#44, refines ADR-008 and ADR-009)
`pnpm build:vercel` runs `pnpm --filter @nook/api db:migrate:deploy` as its last step, after the workspaces build and `scripts/vercel-output.mjs` writes the output. Running it last means a build that fails for any other reason never migrates, and it leaves only Vercel's upload and promotion between the migration and the deploy. The gate lives in `apps/api/src/db/deploy-migration.ts`:
- **Vercel production or preview build** (`VERCEL_ENV`): migrate that environment's `DATABASE_URL_UNPOOLED`. Migrations use the direct endpoint, not the pooler, because DDL and the migration transaction shouldn't go through PgBouncer. Production is the Neon `main` branch. Preview (and Development) is the shared Neon `dev` branch.
- **Not on Vercel** (`VERCEL` and `VERCEL_ENV` unset: local builds, CI): skip. These never touch a remote database. CI migrates its own Postgres service in the Vitest global setup.
- **`VERCEL_ENV=development`**: skip. Run `pnpm db:migrate` by hand.
- **`vercel build` run locally counts as a Vercel build.** The CLI sets `VERCEL` and `VERCEL_ENV` and loads the pulled env, so `vercel build` migrates the preview database (Neon `dev`), and `vercel build --prod` migrates **production (Neon `main`)**. Run `vercel build --prod` locally only if you mean to migrate production.
- **Anything else** fails the build: a missing `DATABASE_URL_UNPOOLED`, an unknown or unset `VERCEL_ENV` on Vercel, a `DATABASE_URL_UNPOOLED` that isn't a `postgres://` or `postgresql://` URL, or a migration error. A deploy never ships code whose schema didn't apply.
- **The build log never shows credentials.** It names the environment and database host only. Every error, including uncaught ones, is printed as its code and message, with the URL and its user info masked. Node's default error dump is never used, because `ERR_INVALID_URL` carries the full input.

`migrateDb` takes a transaction-scoped advisory lock (`pg_advisory_xact_lock`) on one pooled connection while drizzle's migrator runs on another. Concurrent builds (two previews, or a preview and production during a merge) therefore serialize, and the second one finds nothing left to apply. Without the lock, both builds would race on `CREATE SCHEMA drizzle`. The lock wait has a 60 s `lock_timeout`, so a stuck migration fails the build with a clear error instead of hanging it until Vercel's build timeout. Drizzle's journal (`drizzle.__drizzle_migrations`) makes re-runs no-ops.

Rules that follow from this:
- **Migrations are forward-only and backward-compatible with the code that's live.** The migration commits before the new deployment is promoted, so the previous deployment briefly runs against the new schema. If a build fails after migrating, the old deployment keeps running against it. Use expand/contract: add columns and tables first, and drop or rename only in a later release once no deployed code reads them.
- **Preview builds migrate the shared `dev` branch.** A migration on an unmerged PR lands on `dev` for every preview and for local development, and it stays there even if the PR changes or is abandoned. Drizzle records only applied migrations and won't re-run an edited file. So once a PR with a migration has had a preview build, don't edit that migration: add a new one. If an abandoned or edited migration leaves `dev` out of step with `main`, reset the Neon `dev` branch from `main` in the Neon console and redeploy a preview. This supersedes ADR-008's "each preview deployment gets a Neon branch": previews currently share `dev`. Per-preview Neon branches (the Neon Vercel integration) would remove this hazard, but they need an account action.

Why not a GitHub Actions job: it would need Neon credentials as GitHub secrets, duplicated from Vercel. It also wouldn't be ordered against Vercel's own deployment of the same commit. Migrating on startup would put DDL on the request path of a cold function and run it once per instance.

## Client architecture (apps/web)
- Routes: `/` landing, `/b/:slug` board. If the display name is missing on `/b/:slug`, show an inline join card.
- `BoardSession`: owns the `Y.Doc`, `IndexeddbPersistence`, `SyncProvider` (WS + reconnect + status), `Awareness`, and `UndoManager`.
- The canvas renders from a selector layer over Yjs (`useYObjects()`), and React re-renders only the objects that changed.
- Layers: grid (cached), objects, remote presence (cursors, remote selections), local interaction (selection, transformer, marquee, in-progress stroke).
- Strokes in progress (#15): the pen draws its draft locally on every move and publishes it as the awareness field `drawing` (world points, color, width, optional pressure; at most 2,000 points) at 15 Hz. Everyone draws others' drafts and their own on a `drafts` layer, so redrawing a stroke never touches the object layer. On pen-up the draft becomes one `stroke` object (RDP-simplified to 2,000 points if longer) and `drawing` goes back to null.
- Tools are small state machines behind one interface: `onPointerDown/Move/Up`, `cursor`, `shortcut`.

## Observability (PRD §10)
Use structured JSON logs from the gateway for these events: connect, disconnect (with code), persist_fail, sync_latency_ms (server receive → broadcast), and board_load_ms. Gateway event names (#19): `ws_connect`, `ws_disconnect` (`code`, `connected_ms`), `persist_fail`, `doc_update` (`sync_latency_ms`), `board_load` (`board_load_ms`), plus `update_rejected`, `update_resync`, `compact`, `ws_rate_limited`, `ws_connection_rate_limited`, `ws_concurrent_limited`, `rate_limit_fallback`, `update_fail`, `awareness_rejected` and `ws_slow_consumer`. Boards API event names (#6): `board_create` (`board_id`), `board_create_rate_limited`, `rest_rate_limited`, `boards_disabled` and `api_error`; they never carry the path, query or board name. Logs carry the board id, never the slug: board names can be private. Errors are logged through `errorSummary` (`apps/api/src/log.ts`): database errors by SQLSTATE code and routine only, because drizzle's error message embeds the query params (slugs, update bytes). The client reports reconnect counts and time to sync to `console` in dev, and sends them through `navigator.sendBeacon` to `/api/metrics` in prod.
