# Nook

Realtime collaborative whiteboard. No accounts: a board name is the address. Typing the same name lands everyone on the same canvas.
Tagline: **One name. One space. Everyone together.**

This repo is built by an autonomous **software factory**: Claude Code runs `/next-task`, which takes one GitHub issue from the backlog to a merged PR. The coordinator delegates implementation to a fresh `builder` subagent per task, and verification to the `qa` and `reviewer` subagents. `/loop /next-task` keeps it going. Read `docs/factory.md` for how the factory works.

## Source of truth

| What | Where |
|---|---|
| Product requirements | `context/nook-prd.md` (IDs like WB-01, CAN-03, RT-07, AC-05 are cited in issues) |
| Visual design | `docs/design/*.png`. **Look at the PNG** for any UI work. Original: `context/Nook app design.pdf` |
| Design tokens | `docs/design-system.md` |
| Architecture and decisions | `docs/architecture.md` (ADRs). Don't contradict an accepted ADR. To change one, add a new ADR in the same PR and explain why |
| Backlog | GitHub Issues with label `factory`. Source text lives in `factory/backlog/*.md` |

## Stack (decided, see ADRs)

- **pnpm workspaces** monorepo, TypeScript `strict` everywhere, Node 24+.
- `apps/web`: React 19 + Vite SPA, **react-konva** canvas, **Yjs** document, `y-indexeddb` offline cache, `perfect-freehand` strokes. Plain CSS modules with CSS variables from the design system; no UI kit.
- `apps/api`: **Hono** on Vercel Functions (Node runtime, never Edge). REST under `/api/*`, WebSocket gateway at `/api/sync/:slug`.
- `packages/shared`: board-name normalization, the Yjs object schema, zod validators, and wire/message types. Imported by both apps.
- **Neon Postgres** via **Drizzle ORM** (`@neondatabase/serverless` driver). Migrations live in `apps/api/drizzle/`.
- **Upstash Redis** (TCP, `ioredis`) for cross-instance pub/sub fan-out of Yjs updates and awareness.
- Hosting: **Vercel Hobby**. WebSocket connections are force-closed at 300 s, and instances have no affinity. The client must treat reconnects as routine.
- Tests: **Vitest** (unit/integration), **Playwright** (e2e, including multi-browser-context realtime tests).

## Commands

Task T01 creates these. Keep them working; the factory depends on them.

```
pnpm install
pnpm dev            # web + api locally (http://localhost:5173, api proxied)
pnpm check          # lint + typecheck + unit tests. Must pass before any commit
pnpm test:e2e       # Playwright end-to-end against a local build
pnpm db:migrate     # apply Drizzle migrations to $DATABASE_URL
vercel env pull apps/api/.env.local   # get Neon/Redis env vars for local dev
```

**Agents never run `pnpm dev`, `pnpm start` or `pnpm db:migrate`:** they load `apps/api/.env.local`, which points at hosted Neon and Upstash. Use the local-only recipes in `.claude/agents/*.md`.

If `REDIS_URL` is unset, the gateway falls back to an in-process pub/sub. That is fine for local dev and single-instance tests.

## Engineering rules

1. **Board state lives only in the Yjs doc.** The canvas renders from Yjs. All mutations go through `packages/shared` helpers inside `doc.transact(..., LOCAL_ORIGIN)`. No parallel React state for objects.
2. **Presence is ephemeral.** Cursors, selection, participant name and color go through Yjs awareness only. Never persist them (PRD 4.4).
3. **Persistence is incremental.** Append every Yjs update to `board_updates`, and compact into `board_snapshots` periodically. Never rely on whole-board saves alone (PRD 4.5).
4. **Undo is per participant.** `Y.UndoManager` is scoped to `LOCAL_ORIGIN` (ADR-005).
5. **Validate at every boundary.** zod on API input and WebSocket messages, size limits on payloads, rate limits on board creation and connections (PRD 5.4).
6. **Board names are not credentials.** Never expose DB ids in URLs. The URL slug is the normalized name.
7. **Match the design.** Use tokens from `docs/design-system.md`, never ad-hoc hex values. Fraunces for display and board titles, Inter for everything else. For UI tasks, compare a screenshot to the matching PNG in `docs/design/` before finishing.
8. Prefer proven libraries over custom concurrency or canvas primitives (PRD principle 7). But don't add a dependency for something under ~30 lines.
9. Every acceptance criterion in an issue needs a test: unit if it's logic, Playwright if it's user-visible. Realtime behavior is tested with **two or more browser contexts**.
10. Keep files small and cohesive. No dead code, no commented-out code, no TODOs without an issue number.

## Git and PR conventions

- Branch: `t/<issue#>-<short-slug>`. One issue per branch and per PR.
- Commits: Conventional Commits (`feat(canvas): sticky note colors (#14)`).
- PR body: `Closes #<n>`, what changed, how it was verified (commands + results), and screenshots for UI changes.
- `main` is always deployable. Merging to `main` deploys to production on Vercel.
- Never force-push `main`, never skip hooks or CI, and never commit `.env*` files or secrets.

## When stuck

If a task needs a human decision, a secret, or an account action, or it's blocked by an earlier task: label the issue `factory:blocked`, comment exactly what is needed, and move on. Don't guess on product decisions the PRD leaves open. Instead, check `docs/architecture.md`, which records the decisions already made.
