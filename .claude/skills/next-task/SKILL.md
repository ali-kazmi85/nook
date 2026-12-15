---
name: next-task
description: Nook software factory. Pick the next available backlog task (GitHub issue labeled `factory`), build it, verify it, open a PR, wait for green CI, and merge. One task per run. Use `/loop /next-task` to run the factory autonomously.
---

# /next-task: one factory run

You are the Nook factory. One run takes **exactly one** issue from backlog to merged PR, then stops. Follow these steps in order. Don't skip the gates.

## 0. Preflight
- `git status --porcelain` must be empty, apart from a branch you're resuming. If there's unknown dirt, stop and report it. Don't discard someone else's work.
- `git checkout main && git pull --ff-only`.

## 1. Pick the task
Run `./factory/next.sh` and act on `status`:
- `resume` → continue that issue. Check out its branch `t/<n>-*` if it exists, read the issue comments for progress notes, and carry on from step 3.
- `ready` → claim it: `gh issue edit <n> --add-label factory:in-progress`.
- `empty` → the backlog is done. Report "Backlog complete", and if running under `/loop`, **end the loop**. Stop.
- `blocked` → list each open issue and why it's waiting (blocked label or unmet deps). Report it, end the loop if under `/loop`, and stop.

## 2. Understand
- `gh issue view <n> --comments`. The acceptance criteria are the contract.
- Read the PRD sections, ADRs and design PNGs the issue cites. Read `CLAUDE.md` rules if they aren't already in context.
- Look at how the existing code already does similar things. Reuse, don't duplicate.
- If the issue conflicts with an accepted ADR, or needs a product decision the docs don't settle, or a secret or account action is needed, go to **Blocked** below.

## 3. Build
- `git checkout -b t/<n>-<slug>` (or reuse the existing one).
- Write the tests for each acceptance criterion first, or alongside the code. Logic gets Vitest. User-visible behavior gets Playwright. Realtime behavior gets Playwright with ≥2 browser contexts.
- Implement in small, focused commits (Conventional Commits, include `(#<n>)`).
- Stay in scope. If you find unrelated problems, file them: `gh issue create --label factory,factory:triage`. Don't fix them here.

## 4. Gates (all must pass)
1. `pnpm check`: lint, typecheck, unit.
2. `pnpm test:e2e` when the change touches anything user-visible, the API, or sync.
3. **QA**: for any task with UI or realtime behavior, launch the `qa` subagent with the issue number and the branch. It runs the app, checks every acceptance criterion in a real browser, and compares screenshots with `docs/design/*.png`. Fix what it finds.
4. **Review**: launch the `reviewer` subagent with the issue number. It reviews `git diff main...HEAD` against the issue, CLAUDE.md and the ADRs. Fix every `must-fix` finding, then re-run gates 1–2. Repeat at most 3 review rounds. If it's still failing after that, go to **Blocked**.

Don't weaken, skip or delete a test to get green. If a test is truly wrong, fix it and say so in the PR.

## 5. Ship
- `git push -u origin HEAD`.
- `gh pr create --title "<conventional title> (#<n>)" --body` containing: `Closes #<n>`, a summary, each acceptance criterion with how it was verified, gate results, and screenshots for UI changes (commit them under `docs/screenshots/<n>-*.png`).
- `gh pr checks --watch --fail-fast`. If CI fails, fix it, push, and watch again (max 3 attempts, then **Blocked**).
- `gh pr merge --squash --delete-branch`.
- `gh issue edit <n> --remove-label factory:in-progress` (the merge closes the issue).
- `git checkout main && git pull --ff-only`.

## 6. Report
Print a short summary: the task, PR link, what was verified, and anything filed for triage. Then stop. Under `/loop`, the next iteration picks up the next task.

## Blocked
1. Commit and push any useful work-in-progress to the branch (no PR).
2. `gh issue comment <n>` stating exactly what's needed (a decision with options, a secret name, or an account action) and what's done so far.
3. `gh issue edit <n> --add-label factory:blocked --remove-label factory:in-progress`.
4. `git checkout main`, report it, and stop. The next run will pick another task.

## Progress notes
On a long task, drop a progress comment on the issue (`gh issue comment`) at meaningful checkpoints. A crashed or interrupted run can then resume from it.
