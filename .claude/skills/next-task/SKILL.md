---
name: next-task
description: Nook software factory. Pick the next available backlog task (GitHub issue labeled `factory`), have a fresh builder subagent implement it, run QA and review, open a PR, wait for green CI, and merge. One task per run. Use `/loop /next-task` to run the factory autonomously.
---

# /next-task: one factory run (coordinator)

You are the **coordinator**. One run takes **exactly one** issue from backlog to merged PR, then stops.
You don't write application code. The **`builder`** subagent does that, starting fresh each task, so quality doesn't degrade as a loop session grows. You own: picking the task, branching, launching the `builder`, `qa` and `reviewer` subagents, routing findings back to the builder, and shipping.
Keep your own context lean. Don't read source files or diffs yourself. Rely on the subagents' reports.

## 0. Preflight
- `git status --porcelain` must be empty. If there's unknown dirt, stop and report it. Don't discard work.
- `git checkout main && git pull --ff-only`.

## 1. Pick the task
Run `./factory/next.sh` and act on `status`:
- `resume` → find the existing branch `t/<n>-*` (`git branch -a --list '*t/<n>-*'`) and check it out, or create one if none exists. Read the issue comments for progress notes to pass to the builder.
- `ready` → `gh issue edit <n> --add-label factory:in-progress`, then `git checkout -b t/<n>-<short-slug>`.
- `empty` → report "Backlog complete". If under `/loop`, **end the loop**. Stop.
- `blocked` → list each open issue and why it's waiting (blocked label or unmet deps). Report it, end the loop if under `/loop`, and stop.

## 2. Build: launch a fresh `builder`
Launch the `builder` subagent (a **new** instance every task) with: the issue number, the branch name, and any progress notes from a resumed run. Instruct it to implement the issue and report in its format. **Keep its agent id/name.** Follow-up fixes go back to this same builder, so it keeps its context.

Act on its report:
- `STATUS: BLOCKED` → go to **Blocked** with its `BLOCKED_REASON`.
- `STATUS: DONE` but a gate isn't `pass` (or e2e is `not run` without a good reason) → send it back once: "gates must pass". Still failing → **Blocked**.
- File every `FOLLOW-UPS` item: `gh issue create --label factory,factory:triage --title … --body …`.

## 3. Verify: QA and review (max 3 rounds)
QA and the reviewer each run in their **own git worktree**: launch them with `isolation: "worktree"`. They verify a fixed commit while the builder keeps working in the main tree, and they never rebuild a shared `dist`.
- Note `git rev-parse --short HEAD` as **this round's SHA**, and pass it to both verifiers. A new worktree starts at `main`, and each verifier's first step checks out the given SHA.
- If a verifier's report shows a different SHA, or says it couldn't check the SHA out, discard the report and relaunch it. Never route that to the builder as a bug.
- Worktrees whose HEAD moved aren't removed automatically, so clean them up in step 5.

Each round:
1. Launch them in parallel. They're independent: they don't edit code, and they have no stake in it.
   - If the report says `UI_OR_REALTIME: yes`, launch **`qa`** with the issue number and the SHA.
   - Launch **`reviewer`** with the issue number and the SHA.
   - **Round 1:** QA gets `SCOPE: full`, and the reviewer gets no BASE (full diff).
   - **Rounds 2 and later:** delta-scope both. QA gets `SCOPE: delta`, the criteria that failed, and the areas the fix touched (from the builder's report). The reviewer gets `BASE: <SHA it last reviewed>` and its previous findings verbatim.
2. If QA is `PASS` and the reviewer is `APPROVE`:
   - If that QA was `SCOPE: full`, or the task has no QA, go to step 4.
   - If it was `SCOPE: delta`, run one more QA with `SCOPE: full` on the **same SHA**, with no reviewer. If it passes, go to step 4. If it fails, route its findings (step 3); that counts as a round, so after round 3 it leads to **Blocked**. This way the shipped SHA has always had a full QA.
3. Otherwise, route findings to the builder (via **SendMessage** to the saved builder id) as soon as each report arrives. Don't wait for the other verifier: its worktree is pinned to the round's SHA, so the builder can work in parallel.
   - Send the QA `BUGS` and failed criteria, and the reviewer's `MUST-FIX` items, verbatim.
   - Add any `SHOULD-FIX` items you judge cheap and in scope.
   - When you send the first batch, tell the builder that a second batch may follow, and to commit and report once per batch.
   - If the second report arrives while the builder is still fixing, send it as soon as it arrives. Its findings join the same round.
   - **Start the next round only when** both of this round's verifiers have reported (or only the reviewer, for non-UI tasks), **and** the builder has reported after receiving the last batch. Never run two rounds' verifiers at once.

   If SendMessage is unavailable or the builder is gone, launch a fresh `builder` with the issue, the branch, and the findings. Tell it the earlier work is already committed on the branch.

After 3 rounds without both passing, go to **Blocked** with the outstanding findings.

## 4. Ship
- If QA listed screenshots, have the builder copy the ones worth keeping into `docs/screenshots/` and commit them (`docs(qa): … (#<n>)`). Give it the source path and target name for each.
- `git push -u origin HEAD`.
- `gh pr create --title "<conventional title> (#<n>)" --body` with:
  - `Closes #<n>`
  - a summary
  - each acceptance criterion with the test that covers it, from the builder report
  - the gate results
  - QA evidence, with every screenshot **embedded as an inline image** so it renders in the PR: `![<what it shows>](https://github.com/<owner>/<repo>/blob/<head-sha>/docs/screenshots/<file>.png?raw=true)`. Use the pushed commit SHA (`git rev-parse HEAD`), not the branch name, which is deleted on merge. Don't just list paths.
  - the reviewer verdict
- `gh pr checks --watch --fail-fast`. If CI fails, get the failing logs (`gh run view --log-failed`).
  - **Perf test only** (`[perf]` FPS assertion): CI runners vary a lot. All-on-screen FPS is usually 38 to 59 for the same code, and occasionally as low as 29 on a slow runner. Playwright already retries once on CI (`retries: 1`), so a failure means two slow samples on the same runner. First re-run the failed job once on a fresh runner (`gh run rerun <run-id> --failed`), and compare against the same metric in main's last few CI runs (`gh run view <id> --log | grep -oE "(all on screen|at 50%)[^\"]*FPS[^\"]*ms"`). Send it to the builder only if it fails again, or lands clearly below main's range.
  - **Anything else:** send the logs to the builder, push its fix, and watch again.
  - Max 3 attempts (a perf re-run counts), then **Blocked**.
- `gh pr merge --squash --delete-branch`.
- `gh issue edit <n> --remove-label factory:in-progress` (the merge closes the issue).
- `git checkout main && git pull --ff-only`.

### 4b. Verify production
Merging to `main` deploys to production (https://nook-dun-five.vercel.app).
- Wait for the Vercel status on the merge commit: `gh api repos/{owner}/{repo}/commits/$(git rev-parse HEAD)/status --jq '.statuses[] | select(.context=="Vercel") | .state'`. Poll every 30 s for up to 15 min (it's usually `success` within 2–5 min). `failure` or `error`, or no `success` by 15 min, is an incident (see below).
- Then smoke-test with read-only requests: `/`, `/b/<any-slug>` and `/api/health` must return 200. Add a check specific to the task where one is cheap (for example, a string the new chunk must contain, or confirming the production bundle has no `__nookTest`). **Never POST to production**, because that creates real boards.
- **If production is broken:**
  1. Don't revert on your own.
  2. Open an issue labelled `factory,factory:blocked`, titled "Production broken after #<n>", with what failed.
  3. Report it, end the loop, and stop.

## 5. Report
First, remove this run's verifier worktrees. Claude Code creates each one at `.claude/worktrees/agent-<agent id>` and keeps it locked while the session lives. Remove **only the ones for agent ids you launched in this run**, using `git worktree remove -f -f .claude/worktrees/agent-<id>` (the double `-f` overrides the lock), then delete each one's branch (`git branch -D worktree-agent-<id>`, if it exists). Skip any id that has no worktree, since unchanged worktrees are removed automatically. Never remove other worktrees: they may belong to live agents in other sessions.

Print a short summary: the task, PR link, review rounds, QA result, CI attempts, production check, and triage issues filed.

**Triage digest:** if 5 or more issues are labelled `factory:triage` (`gh issue list --label factory:triage --state open`), add a digest to the report. Give one line per issue: what it is in plain words, and your recommendation (promote with a priority, keep, or close). The user promotes them in batches. Don't change triage labels yourself.

Then stop. Under `/loop`, the next iteration picks up the next task with a fresh builder.

## Blocked
1. If the branch has commits, push it (`git push -u origin HEAD`). Don't open a PR.
2. `gh issue comment <n>` stating exactly what's needed (a decision with options, a secret name, an account action, or unresolved findings) and what's done so far.
3. `gh issue edit <n> --add-label factory:blocked --remove-label factory:in-progress`.
4. `git checkout main`, report it, and stop. The next run will pick another task.
