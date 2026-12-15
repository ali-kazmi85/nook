# Nook factory backlog

Source of truth for the GitHub issues. `node factory/sync-issues.mjs` creates them: one issue per `## Txx` section, in order, with `depends:` turned into `**Depends on:** #n` lines (which `factory/next.sh` reads).
Edit a task here **before** it's synced. After syncing, edit the GitHub issue directly.

Milestones: M0 Foundation · M1 Board entry · M2 Canvas · M3 Realtime & persistence · M4 Export & hardening

---

## T01 · Scaffold monorepo, tooling, CI and Vercel deploy
milestone: M0 Foundation
depends:
labels: area:infra

Set up the skeleton every later task builds on. See CLAUDE.md "Stack" and ADR-008.

**Scope**
- pnpm workspace: `apps/web` (Vite + React 19 + TS), `apps/api` (Hono, Node runtime), `packages/shared`. TS strict, path aliases, shared `tsconfig.base.json`.
- ESLint (typescript-eslint, react-hooks) + Prettier. Vitest in every package. Playwright in `apps/web/e2e` with a `webServer` that builds and serves web + api.
- Root scripts: `dev`, `build`, `check` (lint + typecheck + unit), `test:e2e`, `db:migrate` (stub until T03).
- `apps/api`: `GET /api/health` → `{ ok: true, version }`.
- `apps/web`: placeholder page that calls `/api/health` and shows the result. Vite dev server proxies `/api` (including WS upgrades) to the api.
- Vercel: one project at the repo root (`vercel.json` / `vercel.ts`), with static output from `apps/web/dist` and functions from `apps/api`. Node 24.
- GitHub Actions `ci.yml` on PRs and `main`: pnpm install (cached), `pnpm check`, Playwright install + `pnpm test:e2e`. Postgres 17 + Redis 7 service containers, with `DATABASE_URL` / `REDIS_URL` set, for later tasks.
- `.env.example` listing every env var used.

**Acceptance criteria**
- [ ] `pnpm install && pnpm check && pnpm test:e2e` pass on a clean clone.
- [ ] One Playwright test loads the page and sees the health response.
- [ ] CI runs and passes on the PR.
- [ ] A Vercel preview deployment of the PR serves the page and `/api/health` (put the URL in the PR).

## T02 · Design tokens, fonts and base UI components
milestone: M0 Foundation
depends: T01
labels: area:web, ui

Implement `docs/design-system.md`. Reference: `docs/design/03-style-guide.png`.

**Scope**
- `apps/web/src/styles/tokens.css` (all color, radius, spacing and shadow tokens) and `packages/shared/src/design.ts` (the same values for canvas use: sticky colors, participant colors).
- Self-hosted Fraunces and Inter variable fonts.
- Components: `Button` (primary/clay, dark, secondary with icon), `TextInput` (label + helper slot), `StatusPill` (live/reconnecting/offline), `AvatarStack` (initials, overlap, "N here" / "Just you so far"), `Toast`.
- A dev-only `/_styleguide` route rendering every component and swatch.

**Acceptance criteria**
- [ ] `/_styleguide` visually matches `03-style-guide.png` (QA compares the screenshot).
- [ ] No hex color literals in `apps/web/src` outside `tokens.css` (enforced by a lint rule or unit test).
- [ ] Components are keyboard accessible, with visible focus rings in clay.

## T03 · Database schema and migrations (Neon + Drizzle)
milestone: M0 Foundation
depends: T01
labels: area:api, data

Implement the ADR-004 tables.

**Scope**
- Drizzle schema + migrations in `apps/api/drizzle/`: `boards`, `board_updates`, `board_snapshots` (columns and indexes per ADR-004).
- `db` client using `@neondatabase/serverless` (pooled) in prod and node-postgres when `DATABASE_URL` points at localhost (CI).
- Repository module: `getBoardBySlug`, `createBoardIfAbsent(slug, displayName)` (race-safe: `INSERT … ON CONFLICT (slug) DO NOTHING RETURNING`, then select), `appendUpdate`, `loadBoardState` (snapshot + tail), `compact`.
- `pnpm db:migrate` works locally (with `vercel env pull`) and in CI.

**Acceptance criteria**
- [ ] Integration tests against real Postgres (CI service): create-if-absent is idempotent under 20 concurrent calls (exactly one row). Append + load round-trips a Yjs doc. Compaction yields an identical doc state and removes the compacted rows.
- [ ] Migration applied to the Neon dev branch (say so in the PR).

## T04 · SPIKE: WebSocket gateway on Vercel with Redis fan-out
milestone: M0 Foundation
depends: T01
labels: area:realtime, spike

Prove or disprove ADR-003 **on a real Vercel preview deployment** before building on it.

**Scope**
- Minimal `/api/sync/:room` WS function using `ws` and `ioredis` pub/sub. It relays messages to everyone in the room across instances. In-process bus fallback when `REDIS_URL` is unset.
- A script `scripts/spike-ws.ts` that opens N=20 clients against the preview URL (some via separate connections to encourage different instances), sends messages, and measures delivery and P50/P95 latency. It also confirms behavior at the 300 s close (the server-initiated 4000 rotate at ~280 s, then a client reconnect).
- Estimate Upstash command usage for one 4-person, 1-hour session with cursors at 15 Hz, and whether that fits the free tier.

**Acceptance criteria**
- [ ] Results documented in `docs/spikes/T04-ws-on-vercel.md`: delivery rate, latency percentiles, reconnect behavior, quota estimate.
- [ ] ADR-003 updated to **Accepted** (with any adjustments) or to **Superseded** by a new ADR describing the fallback host. If it's the fallback and it needs an account, label this issue `factory:blocked` with exact instructions for the human.

## T05 · Board name normalization (shared)
milestone: M1 Board entry
depends: T01
labels: area:shared

Implement ADR-006 in `packages/shared/src/boardName.ts`: `normalizeBoardName(input) → { ok: true, slug } | { ok: false, reason }` and `validateDisplayName`.

**Acceptance criteria**
- [ ] Table-driven unit tests: `"  Design Sync "` → `design-sync`. `"DESIGN-sync"` and `"design   sync"` → `design-sync`. Unicode (`"Café Ideas"` → `café-ideas`, NFKC full-width digits). Rejects empty, whitespace-only, punctuation-only, and >60 chars. (PRD WB-03, AC-08)
- [ ] Display names: 1–32 chars after trim, control characters stripped.

## T06 · Boards API: resolve-or-create, lookup, rate limiting
milestone: M1 Board entry
depends: T03, T05
labels: area:api

**Scope**
- `POST /api/boards { name }` → normalizes, creates if absent, returns `{ slug, displayName, created: boolean }`. `GET /api/boards/:slug` → metadata or 404.
- zod validation, JSON body limit 4 KB, consistent error shape `{ error: { code, message } }`.
- Rate limiting per IP (ADR-007) with a Redis sliding window and an in-memory fallback. Return 429 with `Retry-After`.
- Security headers middleware (CSP, nosniff, referrer-policy).

**Acceptance criteria**
- [ ] Tests: a new name creates the board (`created: true`). The same name in different case or with extra spaces returns the same slug with `created: false` (WB-01, WB-02, AC-08). An invalid name → 400. The 21st creation in a minute → 429.
- [ ] Responses never include the internal UUID.

## T07 · Landing page
milestone: M1 Board entry
depends: T02, T06
labels: area:web, ui

Build `docs/design/01-landing.png` (PRD 3.1).

**Scope**
- Header: house logo + "nook" wordmark, links "How it works" / "About open boards" (anchors to short sections below the fold).
- Hero: "A shared whiteboard. No sign-up." chip, 3-line Fraunces display headline, subcopy.
- Form card: Board name (live helper "Opens nook.app/b/**<slug>**" using the real host and normalization), Your name, "Enter the nook →", lock-icon privacy note (exact copy from the design).
- Right-side illustrative board preview (static SVG/HTML matching the design: two notes, Landing → Board diagram, cursors, "3 here now").
- Submit: validate inline → `POST /api/boards` → store the display name in `sessionStorage` (and `localStorage` as a default for next time) → navigate to `/b/<slug>`. Show a loading state and error toasts (including 429).
- Responsive down to 375 px wide (preview hidden on small screens).

**Acceptance criteria**
- [ ] Visual match with `01-landing.png` at 1440×900 (QA).
- [ ] Playwright: entering a new name redirects to `/b/<slug>` (AC-01). Empty or invalid inputs show inline errors and don't submit. The Enter key submits.
- [ ] Lighthouse accessibility ≥ 95 on the landing page.

## T08 · Board route, join card and top bar
milestone: M1 Board entry
depends: T07
labels: area:web, ui

**Scope**
- `/b/:slug`: if there's no display name in session, show a centered join card ("Your name" + "Enter the nook") over a blurred board. Then load board metadata (404 → "This nook doesn't exist yet. Create it?" which creates it via POST).
- Each browser session gets a temporary participant id (`sessionStorage`, nanoid). Not persisted server-side (PRD 3.4).
- Top bar per `02-board-active.png`: logo, divider, board title (Fraunces), "Copy link" (copies the URL, toast "Link copied"), lock "Open to anyone with the name". Right side: placeholders for status pill, avatar stack and the Export button (wired later).
- Canvas area placeholder with the paper background + dot grid.

**Acceptance criteria**
- [ ] Playwright: visiting `/b/some-board` directly with a fresh context shows the join card. After entering a name, the board loads with its title (WB-05).
- [ ] Copy link puts the full board URL on the clipboard.
- [ ] Top bar matches the design (QA).

## T09 · Yjs board document model (shared)
milestone: M2 Canvas
depends: T05
labels: area:shared, data

Implement ADR-002 in `packages/shared/src/doc/`.

**Scope**
- Types + zod schemas for objects: `sticky` (text Y.Text, color), `text` (Y.Text, fontSize), `rect`, `ellipse`, `line`, `arrow` (points, dashed?, start/end arrowhead), `stroke` (points, color, width).
- Helpers: `createObject`, `updateObject`, `deleteObjects`, `duplicateObjects`, `bringToFront/sendToBack` (fractional index), `getObjectsSorted`. All run in `doc.transact(fn, origin)`.
- `LOCAL_ORIGIN` symbol, and limits from ADR-007 enforced in helpers.
- `validateDocUpdate(update)` for server-side size/shape checks.

**Acceptance criteria**
- [ ] Unit tests, including **two-doc convergence**: concurrent creates on two docs both survive after exchanging updates (AC-03). Concurrent edits to different props of one object both survive. Re-applying the same update twice produces no duplicates (AC-07). Concurrent bring-to-front on different objects gives a deterministic order.

## T10 · Canvas stage: infinite pan/zoom, dot grid, zoom controls
milestone: M2 Canvas
depends: T08, T09
labels: area:web, canvas

**Scope**
- react-konva `Stage` filling the board area, with a camera `{x, y, zoom}` and zoom clamped to 10%–400%.
- Pan: hand tool drag, space+drag, trackpad two-finger scroll, middle mouse. Zoom: ctrl/⌘+wheel and pinch, around the pointer.
- Dot grid layer that stays crisp at any zoom (draw only the visible region, cached).
- Bottom-right zoom control (− / % / + | fit-to-content) per design. `⌘0` = 100%, `⇧1` = fit.
- Render objects from the Y.Doc (a local doc for now; T18 wires sync), with a `useYObjects` hook that re-renders only changed objects.

**Acceptance criteria**
- [ ] Unit tests for the camera math (screen↔world transforms, zoom-around-point, fit-to-content bounds).
- [ ] Playwright: wheel-zoom changes the % label. Fit-to-content frames seeded objects (CAN-01, CAN-08).
- [ ] 60 FPS panning with 1,000 seeded objects (measure with a `requestAnimationFrame` sampler in a Playwright perf test, and report the number).

## T11 · Tool rail, tool state and keyboard shortcuts
milestone: M2 Canvas
depends: T10
labels: area:web, canvas, ui

**Scope**
- Left tool rail per design: Select (V), Hand (H), Pen (P), Eraser (E), Text (T), Sticky (S), Rectangle (R), Arrow (A), divider, Undo, Redo. Tooltips show the shortcut.
- A tool state machine interface (see the architecture "Client architecture" section) and a cursor per tool.
- Shortcuts are ignored while typing in text inputs or editing on the canvas.

**Acceptance criteria**
- [ ] Clicking or pressing a shortcut activates the tool. The active tool is shown with a clay background (QA vs `02-board-active.png`).
- [ ] Unit tests for the shortcut dispatcher, including suppression while editing.

## T12 · Sticky notes
milestone: M2 Canvas
depends: T11
labels: area:web, canvas

**Scope**
- Sticky tool click → creates a 200×200 note at the point. Double-click empty canvas (Select tool) → creates a note.
- Inline editing: double-click a note → HTML textarea overlay aligned with the Konva transform (zoom/rotation), bound to the Y.Text. Esc or click-outside ends editing.
- Text wraps, Inter 16px, padding 20px. The default color is butter, with a ±2° random tilt and a soft shadow.

**Acceptance criteria**
- [ ] Playwright: create a note via the tool and via double-click, type text, then reload (local IndexedDB for now): the text persists.
- [ ] Visual match with the notes in `02-board-active.png`.

## T13 · Selection, move, resize, rotate, multi-select, delete
milestone: M2 Canvas
depends: T12
labels: area:web, canvas

**Scope**
- Click to select, click empty canvas to deselect, shift-click to toggle, marquee drag selects intersecting objects (CAN-02, CAN-05).
- Drag to move (a multi-selection moves together). Konva Transformer for resize/rotate, styled per design (clay outline, white square handles) (CAN-03, CAN-04).
- Delete/Backspace removes the selection (CAN-06). ⌘D duplicates. Arrow keys nudge (shift = 10px). ⌘A selects all.
- Each gesture is a single Yjs transaction at gesture end. Intermediate positions are local, apart from a throttled live preview transaction every 50 ms, so others see the movement.

**Acceptance criteria**
- [ ] Playwright covers select / deselect / move / resize / multi-select / delete / duplicate.
- [ ] A drag produces at most ~20 updates per second (unit test on the throttle).

## T14 · Contextual toolbar
milestone: M2 Canvas
depends: T13
labels: area:web, canvas, ui

The floating toolbar above the selection, per `02-board-active.png`: color swatches suited to the object type (sticky colors for notes; ink/clay/sage/blue for shapes and strokes), "Aa" font size (S/M/L) for text and notes, duplicate, delete. It repositions on pan/zoom and flips below the selection if there's no room above.

**Acceptance criteria**
- [ ] Changing the color or size updates every selected object in one transaction.
- [ ] Visual match with the design (QA).

## T15 · Freehand pen and eraser
milestone: M2 Canvas
depends: T13
labels: area:web, canvas

**Scope**
- Pen: pointer events (mouse, trackpad, touch, pen pressure where available). Smoothing with `perfect-freehand`. The in-progress stroke is drawn locally and committed on pointerup as one `stroke` object (max 2,000 points, simplified with RDP if over).
- Live drawing for others: broadcast the in-progress points through awareness (ephemeral) at 15 Hz, so remote users see the stroke before commit (AC-04).
- Eraser: drag over strokes to delete strokes it touches (hit-test against the stroke path with a tolerance). It only erases strokes (PRD 4.3), not notes or shapes.

**Acceptance criteria**
- [ ] Playwright: draw a stroke and it exists. Erase it and it's gone. Undo brings it back (once T17 lands, add that assertion there).
- [ ] Unit tests: point simplification, eraser hit-testing.

## T16 · Text tool and shapes (rectangle, ellipse, line, arrow)
milestone: M2 Canvas
depends: T13
labels: area:web, canvas

**Scope**
- Text tool: click to create a text object and enter edit mode immediately. Empty text on blur deletes it.
- Shapes: Rectangle tool (R) drags out a rect, with shift for a square. A sub-option (shown in the contextual toolbar) switches to ellipse. 2px ink stroke, 12px radius, optional centered label text (double-click to edit), matching the "Landing"/"Board" boxes in the design.
- Line/Arrow tool (A): drag from start to end, with an arrowhead at the end. Dashed toggle in the contextual toolbar (like the "Reconnect" arrow in the design).

**Acceptance criteria**
- [ ] Playwright creates each type, edits a label, and toggles dashed.
- [ ] Visual match with the shapes in `02-board-active.png`.

## T17 · Undo / redo (per participant)
milestone: M2 Canvas
depends: T14, T15, T16
labels: area:web, canvas

ADR-005: `Y.UndoManager` over the `objects` map, tracking only `LOCAL_ORIGIN`, captureTimeout 500 ms. ⌘Z / ⇧⌘Z / ⌘Y and the rail buttons, which are disabled when the stack is empty. Selection restores on undo where possible (CAN-07).

**Acceptance criteria**
- [ ] Unit test with two docs: A creates, B creates, A undoes → only A's object disappears on both.
- [ ] Playwright: undo/redo for create, move, color change, delete, and stroke erase.

## T18 · Empty board state
milestone: M2 Canvas
depends: T16
labels: area:web, ui

Build `docs/design/04-board-empty.png`: shown when the board has zero objects. Illustration, "A fresh nook." heading, subcopy, three quick-action cards (Sticky note S / Draw P / Shape R) that activate the tool, and the "Bring people in" card with the board name + Copy link. It disappears when the first object is created, by anyone.

**Acceptance criteria**
- [ ] Visual match (QA). The cards activate the right tools. It hides as soon as an object exists.

## T19 · Realtime gateway: sync protocol and persistence
milestone: M3 Realtime & persistence
depends: T04, T03, T09
labels: area:realtime, area:api

Turn the spike into the production gateway per ADR-003 (as amended by T04).

**Scope**
- `/api/sync/:slug`: validates the slug and that the board exists. Rate limit per IP. y-protocols sync + awareness, binary messages, 1 MB max message.
- Subscribe to `board:<id>` → load snapshot + tail → sync step 1/2. On inbound update: `validateDocUpdate` → `appendUpdate` (awaited) → publish → broadcast locally. Dedupe the instance's own publications.
- Rotate the connection with close code 4000 at ~280 s. Heartbeat ping every 25 s. Clean up the room's state when the last local socket leaves.
- Compaction trigger (ADR-004) after N updates, run with `waitUntil`.
- Structured logs (see "Observability" in architecture).

**Acceptance criteria**
- [ ] Integration tests (real Postgres + Redis in CI) with headless Yjs clients: two clients converge. A late joiner receives full state. A client that's offline during edits catches up on reconnect with no duplicates (RT-01, RT-02, RT-08). Gateway restart mid-session → clients reconnect and nothing is lost (AC-09).
- [ ] Updates are visible to the other client in < 200 ms P95 locally (measured in the test).

## T20 · Client sync provider, connection status, offline cache
milestone: M3 Realtime & persistence
depends: T19, T17
labels: area:realtime, area:web

**Scope**
- `SyncProvider` wrapping the WS: exponential backoff with jitter (immediate on code 4000), resync on reconnect, pause on `navigator.onLine === false`, and resume on `online` / visibility change (RT-06, RT-07).
- `y-indexeddb` keyed by slug, so edits made while offline survive a refresh and sync when connectivity returns.
- Status pill wired up: Live / Reconnecting (after 1 s disconnected) / Offline (browser offline or > 3 failed attempts) (RT-10).
- Replace the local-only doc from M2 with the synced doc.

**Acceptance criteria**
- [ ] Playwright with 2 contexts: AC-02 (both see the same canvas). AC-03 (simultaneous creates, both survive). AC-07: `context.setOffline(true)` on A, B keeps editing, A edits offline, A goes back online → both converge with no duplicates, and the pill goes Live → Offline → Live.
- [ ] Forced server-side close(4000) reconnects invisibly (no status flicker beyond 1 s).

## T21 · Presence: participants, avatars and live cursors
milestone: M3 Realtime & persistence
depends: T20
labels: area:realtime, area:web, ui

**Scope**
- Awareness state: `{ participantId, name, color, cursor (world coords), selection: id[], editingId, liveStroke }`. Colors are assigned per session from the participant palette, avoiding colors already in use on the board. Self = clay.
- Top-bar avatar stack (dedupe by participantId, so the same person in two tabs counts once) with "N here" / "Just you so far" (RT-04).
- Remote cursors with name tags, rendered in world space, interpolated for smoothness. Throttle outbound at 15 Hz. Hide the cursor when the pointer leaves the canvas (RT-03).
- Remote live strokes (from T15) rendered in the participant's color.

**Acceptance criteria**
- [ ] Playwright with 3 contexts: each sees the others' names in the stack and their cursors move. Closing a context removes that participant within 35 s (AC-05). Drawing in A is visible in B before pointerup (AC-04).
- [ ] Visual match: cursors and tags as in `02-board-active.png`.
- [ ] Presence never appears in `board_updates` (integration test).

## T22 · Remote selection and "is editing" indicators
milestone: M3 Realtime & persistence
depends: T21
labels: area:realtime, area:web, ui

Show objects selected by others with a 2px outline in their color. While someone edits text, show an "<Name> is editing" tag above the object (RT-05), as in the design.

**Acceptance criteria**
- [ ] Playwright with 2 contexts: B sees A's selection outline and the editing tag, which clear when A deselects or stops editing.

## T23 · Persistence hardening: compaction and recovery
milestone: M3 Realtime & persistence
depends: T20
labels: area:realtime, data

**Scope**
- Compaction (ADR-004) runs in a transaction, can safely run concurrently with appends (advisory lock per board), and also runs from a Vercel Schedule (daily) for idle boards.
- Load path tolerates a corrupt tail update: skip it, log `persist_corrupt`, never block the board.
- Board `updated_at` / `last_seq` maintained.

**Acceptance criteria**
- [ ] Integration: AC-06 (create content, all leave, a new user joins → identical content), even when it spans a compaction. Concurrent compaction + appends lose nothing (stress test: 2 writers × 1,000 updates while compacting).

## T24 · Limits and abuse protection
milestone: M3 Realtime & persistence
depends: T19
labels: area:api, area:realtime, security

Enforce ADR-007 end to end: object count, stroke points, text length, message and snapshot size (server rejects with a specific close code; the client shows a toast). Connection rate limits. Display-name sanitization. Audit that user text is never injected as HTML. Add the security headers check to e2e (PRD 5.4).

**Acceptance criteria**
- [ ] Tests for each limit (server rejects, client informs). Rate-limit tests. An XSS payload in a note or name renders inertly.

## T25 · Export PNG and SVG
milestone: M4 Export & hardening
depends: T17
labels: area:web, canvas

Top-bar "Export ▾" menu: "PNG (whole board)" and "SVG (whole board)". Export the full content bounds with 32px padding on the paper background (optional transparent toggle for PNG), at 2× pixel ratio, capped at 8k px. SVG is generated from the doc model (rects, ellipses, paths, text with Inter), not rasterized. Filename `<slug>-YYYY-MM-DD.png|svg` (PRD 4.6).

**Acceptance criteria**
- [ ] Playwright downloads both. PNG dimensions match the content bounds. SVG parses and contains the expected element count and the text.

## T26 · Acceptance suite AC-01…AC-09 and production smoke
milestone: M4 Export & hardening
depends: T21, T22, T23, T24, T25
labels: area:qa

Consolidate a single Playwright project `acceptance` with one spec per PRD acceptance criterion (AC-01 … AC-09). Each runs on its own, uses multiple contexts where needed, and is named after the AC. Add a `smoke:prod` script that runs AC-01, AC-02, AC-04 and AC-05 against the production URL, plus a GitHub Action that runs it after each production deploy (`deployment_status` event).

**Acceptance criteria**
- [ ] All nine AC specs pass in CI. Prod smoke passes against the live deployment (link the run).

## T27 · Performance and instrumentation pass
milestone: M4 Export & hardening
depends: T26
labels: area:perf

Measure against PRD §5.1 and §10: initial load (< 3 s, with a JS bundle budget enforced in CI), board load (< 2 s for 500 objects), sync latency P95 (< 200 ms between two prod clients), 60 FPS interaction with 1,000 objects. Fix the largest regressions found. Add `/api/metrics` beacon ingestion (logs only) for reconnects, sync latency and load time.

**Acceptance criteria**
- [ ] `docs/perf.md` with measured numbers vs targets, and the CI bundle-size budget in place.

## T28 · README and operator docs
milestone: M4 Export & hardening
depends: T26
labels: docs

README: what Nook is, local setup (Vercel link + env pull + migrate + dev), architecture summary linking the ADRs, how the factory works, deployment, and limits. Make sure `.env.example` is complete.

**Acceptance criteria**
- [ ] A fresh clone following the README reaches a working local board.
