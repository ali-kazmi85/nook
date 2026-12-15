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
Each round:
1. If the report says `UI_OR_REALTIME: yes`, launch the **`qa`** subagent with the issue number. Launch the **`reviewer`** subagent with the issue number. Launch them in parallel. They're independent: they don't edit code, and they have no stake in it.
2. If QA is `PASS` and the reviewer is `APPROVE`, go to step 4.
3. Otherwise, send the builder (via **SendMessage** to the saved builder id) the QA `BUGS`/failed criteria and the reviewer's `MUST-FIX` items verbatim, plus any `SHOULD-FIX` items you judge cheap and in scope. Wait for its new report, then start the next round.
   If SendMessage is unavailable or the builder is gone, launch a fresh `builder` with the issue, the branch, and the findings. Tell it the earlier work is already committed on the branch.

After 3 rounds without both passing, go to **Blocked** with the outstanding findings.

## 4. Ship
- If QA saved screenshots under `docs/screenshots/` that aren't committed, have the builder commit them (`docs(qa): … (#<n>)`).
- `git push -u origin HEAD`.
- `gh pr create --title "<conventional title> (#<n>)" --body` with:
  - `Closes #<n>`
  - a summary
  - each acceptance criterion with the test that covers it, from the builder report
  - the gate results
  - QA evidence, with every screenshot **embedded as an inline image** so it renders in the PR: `![<what it shows>](https://github.com/<owner>/<repo>/blob/<head-sha>/docs/screenshots/<file>.png?raw=true)`. Use the pushed commit SHA (`git rev-parse HEAD`), not the branch name, which is deleted on merge. Don't just list paths.
  - the reviewer verdict
- `gh pr checks --watch --fail-fast`. If CI fails, get the failing logs (`gh run view --log-failed`), send them to the builder, push its fix, and watch again. Max 3 attempts, then **Blocked**.
- `gh pr merge --squash --delete-branch`.
- `gh issue edit <n> --remove-label factory:in-progress` (the merge closes the issue).
- `git checkout main && git pull --ff-only`.

## 5. Report
Print a short summary: the task, PR link, review rounds, QA result, CI attempts, and triage issues filed. Then stop. Under `/loop`, the next iteration picks up the next task with a fresh builder.

## Blocked
1. If the branch has commits, push it (`git push -u origin HEAD`). Don't open a PR.
2. `gh issue comment <n>` stating exactly what's needed (a decision with options, a secret name, an account action, or unresolved findings) and what's done so far.
3. `gh issue edit <n> --add-label factory:blocked --remove-label factory:in-progress`.
4. `git checkout main`, report it, and stop. The next run will pick another task.
