# The Nook software factory

Claude Code builds Nook one backlog task at a time. The main session acts as a thin coordinator. A fresh `builder` subagent implements each task, and independent `qa` and `reviewer` subagents verify it, so the quality of task 28 matches task 1. Each run of `/next-task` takes a GitHub issue all the way to a merged PR. `/loop /next-task` repeats that until the backlog is empty or everything left is blocked.

## Pieces

| Piece | File | Role |
|---|---|---|
| Constitution | `CLAUDE.md` | Stack, rules and conventions loaded by every run |
| Specs | `context/nook-prd.md`, `docs/design/*.png`, `docs/design-system.md`, `docs/architecture.md` | What to build, how it looks, and decisions already made (ADRs) |
| Backlog | GitHub Issues labeled `factory` (source: `factory/backlog.md`) | Tasks with acceptance criteria and `**Depends on:** #n` lines |
| Picker | `factory/next.sh` | Deterministic choice: resume in-progress work, otherwise the lowest-numbered open task whose deps are closed |
| Coordinator | `.claude/skills/next-task/SKILL.md` | The procedure: pick → builder → QA + review → PR → CI → merge. It writes no code |
| Builder | `.claude/agents/builder.md` | Fresh subagent per task. Implements the issue with tests until the gates pass, and fixes findings routed back to it. It never pushes or merges |
| Reviewer | `.claude/agents/reviewer.md` | Independent diff review against the issue, CLAUDE.md and ADRs |
| QA | `.claude/agents/qa.md` | Drives the real app (multi-context for realtime), compares with the design PNGs |
| CI | `.github/workflows/ci.yml` (created by T01) | `pnpm check` + Playwright e2e with Postgres and Redis services |
| Deploy | Vercel Git integration | PR → preview deployment (with a Neon branch). `main` → production |

## Running it

```bash
cd ~/code/nook
claude                      # use auto mode (or acceptEdits) so a loop isn't stalled by prompts
> /next-task                # one task, then stop
> /loop /next-task          # keep going; the loop ends itself when the backlog is empty or blocked
```

Watch progress on the GitHub issues and PRs. Each issue gets the `factory:in-progress` label while it's being worked on, and its PR describes how every acceptance criterion was verified.

## Labels

- `factory`: part of the backlog.
- `factory:in-progress`: claimed by a run. If a run dies, the next run resumes it.
- `factory:blocked`: needs a human. The issue comment says what's needed. Fix it, then remove the label.
- `factory:triage`: an out-of-scope finding a run filed. Review it, then either add `factory` + `**Depends on:**` to queue it, or close it.

## Steering

- **Change upcoming work:** edit the GitHub issue (acceptance criteria are the contract).
- **Add work:** create an issue with label `factory`, a `**Depends on:** #a, #b` (or `none`) first line, and acceptance criteria. Lower numbers run first, so dependencies control ordering.
- **Change a decision:** edit or add an ADR in `docs/architecture.md` on `main`. Every run reads it.
- **Pause:** stop the loop (Esc / Ctrl-C), or add `factory:blocked` to the next issue.
- **Re-seed from the backlog file:** `node factory/sync-issues.mjs`. It's idempotent and only creates tasks that are missing.

## Human checkpoints

Even with an autonomous loop, these need you, and the factory will label the issue `factory:blocked` and stop on them:
- Account or billing actions (Vercel, Neon, Upstash, GitHub settings).
- The T04 spike outcome, if it recommends moving the gateway off Vercel.
- Any change to an accepted ADR that the factory proposes but can't justify within the task.
