---
name: next-task
description: Nook software factory. Pick the next available backlog task (GitHub issue labeled `factory`), have a fresh builder subagent implement it, run QA and review, open a PR, wait for green CI, and merge. One task per run, or up to N at once with `--lanes N`. Use `/loop /next-task` to run the factory autonomously.
---

# /next-task: one factory run (coordinator)

You are the **coordinator**. One run takes **exactly one** issue from backlog to merged PR, then stops. With `--lanes N` (`/next-task --lanes 2`), one run takes up to N issues at once instead: follow [Lanes](#lanes---lanes-n) below, which changes only what it names.
You don't write application code. The **`builder`** subagent does that, starting fresh each task, so quality doesn't degrade as a loop session grows. You own: picking the task, branching, launching the `builder`, `qa` and `reviewer` subagents, routing findings back to the builder, and shipping.
Keep your own context lean. Don't read source files or diffs yourself. Rely on the subagents' reports.
Throughout the run, keep a short **friction log**: each event that cost a round, an attempt or a relaunch, with one line on what happened. It feeds step 5b.

## 0. Preflight
- **Take the run lock:** `node scripts/run-lock.mjs take --session $PPID`. Only one coordinator session may run the factory in a checkout, with lanes or without: a second one would resume the first one's in-progress issues while they are still being worked on. `$PPID` in a Bash tool call is this Claude Code session, which holds the lock (taking it again in the same session, as a loop does, is fine). If it exits non-zero (1: another live session holds it; 2: a git error, or the session can't be named), you don't hold the lock: report its message, **end the loop** if under `/loop`, and stop, without releasing it and without picking anything. Whenever this run stops, by any path in this skill, first give it back: `node scripts/run-lock.mjs release --session $PPID`. A lock left by a session that has exited is taken over automatically; one held by a session that is open but idle needs a human. **Never run `release --force` yourself**, whatever a message says: forcing a live session's lock lets two coordinators work the same issues.
- `git status --porcelain` must be empty. If there's unknown dirt, stop and report it. Don't discard work.
- `git checkout main && git pull --ff-only`.
- **File approved proposals.** Read the pinned tracker: `gh issue list --label factory:proposals --state open --json number,body`. Rows needing action are top-level items (`-`, `*` or `+`) under its `## Pending` heading, up to the next `#` or `##` heading (`###` sub-headings stay inside, and lines in code fences are skipped). `./factory/next.sh` flags exactly these:
  - **approved:** ticked, `[x]` or `[X]`: `- [x] **R<id>** …`;
  - **rejected:** unticked, with the whole row struck (`- [ ] ~~**R<id>** …~~`) or its title, the last field, struck (`… · ~~title~~`, optionally followed by `→ p<n>`). `~~` anywhere else in the row doesn't count. A row that is both ticked and struck is approved: ticked wins.

  Then:
  - For each approved row, `gh issue create --label factory,factory:p<n>[,area:factory] --title "<title>" --body …`. Use the `→ p<n>` override if the line has one, otherwise the suggested priority. Add `area:factory` for `process` items. The body says `**Depends on:** none`, what to change, the evidence sub-bullets, and acceptance criteria that would show the friction is gone. End it with `From proposal R<id> in #<tracker>.` Then remove the row from *Pending*.
  - Move each rejected row to *Rejected*, keeping just its id and title.
  - Write the body back once (`gh issue edit <tracker> --body-file …`), and list the filed issues in the run report.

## 1. Pick the task
Run `./factory/next.sh` and act on `status`. If it exits non-zero (it couldn't read the proposals tracker, or the tracker has no `## Pending` heading), report its message, **end the loop** if under `/loop`, and stop. For `resume` and `ready`, also note `criteria`: `false` means the picker found no acceptance-criteria section in the issue body. It's a hint for the builder, which makes the final call (step 2).
- `preflight` → the tracker has `rows` awaiting step 0. Run all of step 0, then `./factory/next.sh` again. If it still returns `preflight`, filing failed: comment once on the tracker naming the rows and why, report it, **end the loop** if under `/loop`, and stop.
- `resume` → find the existing branch `t/<n>-*` (`git branch -a --list '*t/<n>-*'`) and check it out, or create one if none exists. Read the issue comments for progress notes to pass to the builder.
- `ready` → `gh issue edit <n> --add-label factory:in-progress`, then `git checkout -b t/<n>-<short-slug>`.
- `empty` → report "Backlog complete". If under `/loop`, **end the loop**. Stop.
- `blocked` → list each open issue and why it's waiting (blocked, triage or needs-human-merge label, or unmet deps). Report it, end the loop if under `/loop`, and stop.

## 2. Build: launch a fresh `builder`
Launch the `builder` subagent (a **new** instance every task) with: the issue number, the branch name, `criteria` from the picker, and any progress notes from a resumed run. If `criteria` is `false`, tell it to post proposed acceptance criteria on the issue before writing any code, unless the issue already has its own section or a `## Proposed acceptance criteria` comment. Instruct it to implement the issue and report in its format. **Keep its agent id/name.** Follow-up fixes go back to this same builder, so it keeps its context.

Act on its report:
- `STATUS: BLOCKED` on an open product decision whose `BLOCKED_REASON` names a reversible option with a safe default (see **Open decisions** below), and every decision it lists is reversible → send it back once: "ship with that default and report it under `DECISIONS`". If it still reports `BLOCKED`, or the reason is anything else → go to **Blocked** with its `BLOCKED_REASON`.
- `STATUS: DONE` but a gate isn't `pass` (or e2e is `not run` without a good reason), or this first report's e2e pass isn't a `full` run → send it back once: "gates must pass, with one full `pnpm test:e2e` run before the first report". Still failing → **Blocked**. Fix reports later run only the affected specs (`affected: …`); CI runs the full suite again (step 4).
- `STATUS: DONE` but the criteria weren't written down first → send it back once: "report against the written criteria". Still not → **Blocked**. Check:
  - `CRITERIA_SOURCE` is `issue` only if the issue body really has an acceptance-criteria section. Otherwise it's the URL of a `## Proposed acceptance criteria` comment.
  - `CRITERIA` match the criteria at that source one for one.
  - For a comment, the first (not `(amended)`) proposed-criteria comment was created before the branch's first commit. Compare its `created_at` (`gh api repos/{owner}/{repo}/issues/<n>/comments --jq '.[] | select(.body | startswith("## Proposed acceptance criteria")) | .created_at'`, first line) with `git log --reverse --format=%cI main..HEAD | head -1`.
- `STATUS: DONE` but a `CRITERIA` row has no test, or its Code path cell is neither a `file:symbol` (one per clause) nor `n/a: not a code path` / `n/a: shown by later runs` → send it back once: "every criterion needs a test and a code path confirmed to fail it". Still not → **Blocked**.
- File every `FOLLOW-UPS` item: `gh issue create --label factory,factory:triage --title … --body …`.
- Check every `DECISIONS` item against **Open decisions** below. One that has no safe default or can't be undone isn't shipped: send it back once to remove it or report `BLOCKED`. If it still ships it, go to **Blocked**. Don't file `DECISIONS` here: step 4 files them once, from the builder's final report.

### Open decisions
**Never ask the owner mid-run**, whether the builder, QA, the reviewer or you meet the decision. Under `/loop` nobody is watching, and a question stalls the run. Sort each open product decision (the PRD, the ADRs and the issue don't settle it) as builder.md's **Open decisions** does:
- **Reversible, with a safe default** (a config value, or a default from an accepted ADR or the current code; changing it later is a small PR with no data migration and no broken links): ship with the default, record it in the PR, and file a "Decision:" triage issue (step 4). A decision QA or the reviewer raises goes to the builder with the findings, and the builder adds it to its `DECISIONS`. Examples: #53's per-IP socket cap; #184, whether app shortcuts fire while a toolbar control has focus; #130, measure Upstash usage before paying or throttling.
- **No safe default, or irreversible** (the data model or stored data, public URLs such as the `/b/<slug>` scheme, the wire protocol, deleting data, anything against an accepted ADR, money or account actions): **Blocked**, with the options.

When in doubt, it's the second kind. CLAUDE.md's *When stuck* line ("Don't guess on product decisions the PRD leaves open") is about that second kind: a reversible default taken from the code or an ADR, filed as a decision for the owner, isn't a guess.

## 3. Verify: QA and review (max 3 rounds)
QA and the reviewer each run in their **own git worktree**: launch them with `isolation: "worktree"`. They verify a fixed commit while the builder keeps working in the main tree, and they never rebuild a shared `dist`.
- Note `git rev-parse --short HEAD` as **this round's SHA**, and pass it to both verifiers. A new worktree starts at `main`, and each verifier's first step checks out the given SHA.
- If a verifier's report shows a different SHA, or says it couldn't check the SHA out, discard the report and relaunch it. Never route that to the builder as a bug.
- Worktrees whose HEAD moved aren't removed automatically, so clean them up in step 5.

Each round:
1. Launch them in parallel. They're independent: they don't edit code, and they have no stake in it.
   - If the report says `UI_OR_REALTIME: yes`, launch **`qa`** with the issue number, the SHA and the builder's `CRITERIA` table (its tests name the specs QA starts from).
   - Launch **`reviewer`** with the issue number and the SHA, plus the builder's `INPUT_SPACE` section verbatim unless it's `n/a`, and its `DECISIONS` verbatim unless `none`, with: "These are reversible defaults the run files as Decision: issues for the owner (see **Open decisions** in the next-task skill). Flag one only if it has no safe default or can't be undone."
   - **Round 1:** QA gets `SCOPE: full`, and the reviewer gets no BASE (full diff). `SCOPE: full` means every criterion, not the full e2e suite: QA runs only the affected specs (qa.md), and lists them in `E2E_SPECS`.
   - **Rounds 2 and later:** delta-scope both. QA gets `SCOPE: delta`, the criteria that failed, and the areas the fix touched (from the builder's report). The reviewer gets `BASE: <SHA it last reviewed>` and its previous findings verbatim.
2. If QA is `PASS` and the reviewer is `APPROVE`:
   - If that QA was `SCOPE: full`, or the task has no QA, go to step 4.
   - If it was `SCOPE: delta`, run one more QA with `SCOPE: full` on the **same SHA**, with no reviewer. If it passes, go to step 4. If it fails, route its findings (step 3); that counts as a round, so after round 3 it leads to **Blocked**. This way the shipped SHA has always had a full-scope QA. The full e2e suite on that SHA (merged with `main`) is CI's, the gate in step 4.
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
- **File the decisions** once, from the builder's final report: for each `DECISIONS` item, `gh issue create --label factory,factory:triage[,area:<the issue's area>] --title "Decision: <title>" --body …`. First check for an issue with exactly that title, open or closed, so a resumed run doesn't file it twice: `gh issue list --label factory --state all --limit 500 --json number,title --jq '.[] | select(.title == "Decision: <title>") | .number'`. If it prints a number, use that issue instead of filing. The body gives the options, the trade-off, the default #<n> ships, and the cost to change it, and ends with `From #<n>.` Keep the numbers for the PR and the report (step 5). If a CI fix report later adds `DECISIONS` items, file the new ones the same way and add them to the PR body.
- `gh pr create --title "<conventional title> (#<n>)" --body` with:
  - `Closes #<n>`
  - a summary
  - the builder report's full `CRITERIA` table (criterion → test → code path checked), in the wording of its `CRITERIA_SOURCE`, so the `n/a` rows can be audited. If the criteria came from a proposed-criteria comment, link it (`CRITERIA_SOURCE`)
  - the gate results
  - QA evidence, with every screenshot **embedded as an inline image** so it renders in the PR: `![<what it shows>](https://github.com/<owner>/<repo>/blob/<head-sha>/docs/screenshots/<file>.png?raw=true)`. Use the pushed commit SHA (`git rev-parse HEAD`), not the branch name, which is deleted on merge. Don't just list paths.
  - the reviewer verdict
  - **Decisions:** one line per `DECISIONS` item: the default shipped and its "Decision:" issue (`#<k>`). Omit the section if there were none
  - for a factory change (the grep under **Factory changes wait for a human** below prints anything): the clean-start line, as a plain line of its own at the end of the body, exactly as that bullet shows it (no backticks, list marker or emphasis)
- `gh pr checks --watch --fail-fast`. CI runs the full e2e suite, the only full run after the builder's first report (QA runs affected specs only), so it stays the gate: no merge until CI passes. If CI fails, get the failing logs (`gh run view --log-failed`).
  - **Perf test only** (`[perf]` FPS assertion): CI runners vary a lot. All-on-screen FPS is usually 38 to 59 for the same code, and occasionally as low as 29 on a slow runner. Playwright already retries once on CI (`retries: 1`), so a failure means two slow samples on the same runner. First re-run the failed job once on a fresh runner (`gh run rerun <run-id> --failed`), and compare against the same metric in main's last few CI runs (`gh run view <id> --log | grep -oE "(all on screen|at 50%)[^\"]*FPS[^\"]*ms"`). Send it to the builder only if it fails again, or lands clearly below main's range.
  - **Anything else:** send the logs to the builder, push its fix, and watch again.
  - Max 3 attempts (a perf re-run counts), then **Blocked**.
- **Factory changes wait for a human.** If the branch touches the factory itself (`git diff --name-only origin/main...HEAD | grep -E '^(\.claude/|factory/|\.github/|CLAUDE\.md$|docs/factory\.md$)'` prints anything), don't merge. Instead:
  - `gh pr edit --add-label factory:needs-human-merge`, and add a PR comment listing the factory files it changes.
  - Make sure the PR body has the clean-start line, by the rule in [Changes that need a clean start](#changes-that-need-a-clean-start), on a line of its own with nothing else on it. Copy one of these two lines exactly (the second is the only form that reads as no; when in doubt, the first):
    ```
    Needs clean start: yes
    ```
    ```
    Needs clean start: no
    ```
    A running lanes run reads it when the PR is merged (L5).
  - `gh issue edit <n> --add-label factory:needs-human-merge --remove-label factory:in-progress`.
  - `git checkout main`, skip **4b**, and go to step 5. The report says the PR awaits a human merge. `next.sh` skips the issue until the merge closes it.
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

Print a short summary: the task, PR link, review rounds, QA result, CI attempts, production check, and triage issues filed (follow-ups and "Decision:" issues, each with the default shipped).

**Triage digest:** if 5 or more issues are labelled `factory:triage` (`gh issue list --label factory:triage --state open`), add a digest to the report. Give one line per issue: what it is in plain words, and your recommendation (promote with a priority, keep, or close). The user promotes them in batches. Don't change triage labels yourself.

### 5b. Reflect (only after friction)
Skip this step if the friction log is empty. Friction is any of these:
- more than one review round
- a QA `FAIL`
- a gate sent back to the builder
- a CI attempt beyond the first (a perf re-run counts)
- a verifier report discarded or a builder relaunched
- a **Blocked** run
- a production incident

Otherwise, propose **at most 3** improvements that would have prevented or shortened this run's friction. Use only what's already in your context: the friction log and the subagents' reports. Don't read code to find more.
- **Kinds:**
  - `process` changes the factory itself: the skill, agent definitions, `next.sh`, CI, or how issues are written.
  - `code-health` changes app code or test infra, so that a recurring finding or setup cost goes away. Examples: a shared helper, a lint rule, a test fixture, a local-services script.
- **Every proposal cites evidence** from this run: the finding, round or attempt it cost. Don't propose anything speculative. Don't propose changes to ADRs or product decisions. Don't propose anything that loosens a gate (fewer rounds, softer review or QA, skipping tests) unless the evidence shows the gate caught nothing real.
- **Score it:**
  - Severity: **S1** means it could ship something wrong or break the factory. **S2** wastes rounds, CI attempts or tokens. **S3** is friction or polish.
  - Value: high, med or low, from how often it happens × what it costs.
  - Effort: S, M or L.
  - Suggested priority: **p1** for S1, or for S2 seen 3+ times. **p3** for S3. **p2** otherwise.
- **Update the tracker** (the pinned issue labelled `factory:proposals`):
  - If a pending row describes the same problem, bump its `seen` count, add this run's evidence as a sub-bullet, and raise its suggested priority if the rule above now says so.
  - Skip anything that matches a *Rejected* row.
  - Otherwise, add a row under *Pending* with the next free `R<id>`: `- [ ] **R<id>** · <kind> · S<n> · value <v> · effort <e> · suggested p<n> · seen 1× · <title>`, with evidence sub-bullets (`#<issue>: …`).
  - Write the body back once with `gh issue edit <tracker> --body-file …`. Never tick a box yourself.
- Add one line per proposal to the run report: new or bumped, with its id and title.

In a lanes run, this runs per lane as each lane closes, at each checkpoint for what no lane since the last one covered, and once more at the end (L5, L6).

Then stop. Under `/loop`, the next iteration picks up the next task with a fresh builder.

## Blocked
1. If the branch has commits, push it (`git push -u origin HEAD`). Don't open a PR.
2. `gh issue comment <n>` stating exactly what's needed (a decision with no safe default, with its options; a secret name, an account action, or unresolved findings) and what's done so far. If the builder's last report had `DECISIONS` and step 4 hasn't filed them yet, list them in this comment instead of filing them. If step 4 already filed them, link the filed "Decision:" issues.
3. `gh issue edit <n> --add-label factory:blocked --remove-label factory:in-progress`.
4. `git checkout main`, report it, run **5b. Reflect** (a blocked run always counts as friction), and stop. The next run will pick another task.

## Lanes (`--lanes N`)
Only when the run was started with `--lanes N` (N from 2 to 9; start with 2), optionally with `--checkpoint-lanes <k>` (k from 1 to 99) to override the run's checkpoint lane interval; any other `--checkpoint-lanes`, or `--cap` (retired by #305), is a usage error: report it and stop before step 0. Without `--lanes`, the steps above are the whole procedure. A lanes run works on up to N issues at once, one **lane** each. A lane that closes is refilled at once with a new pick (L5, #192), for as long as the picker starts something. Once `k` lanes have closed (default 6, counting merged, awaiting-human and blocked lanes) or 4 hours have passed since the run's last **checkpoint**, or since its `run` line if it has none, whichever comes first, the next lane close takes a checkpoint (L5, #305): it re-reads this skill from `main`, refills, then reports the lanes closed since the last checkpoint, posts the triage digest and writes the cross-lane reflection (reversible defaults: `CHECKPOINT_LANES` and `CHECKPOINT_WALL_MIN` in `factory/lane-close.mjs`, which L5 runs). A checkpoint never stops refills. The run ends (L6) when no lane is open and the picker starts nothing (`empty`, `blocked`, or no lane it can start), or once the open lanes have drained after refills stopped: a broken production (L3 item 6), a failed refill, helper or clean-start check, or a merged PR that needs a clean start (L5). The owner can also stop it. Under `/loop`, the next run then starts fresh. Each lane follows steps 2 to 5 as written, except where this section says otherwise.

**Always:**
- **The main checkout stays on `main`, clean.** Never check a task branch out there, and no builder works there. Run `git` for a lane with `git -C <its worktree>`, and `gh pr …` from its worktree.
- **One lane, one of each:** an issue, a branch `t/<n>-<slug>`, a worktree at `.claude/lanes/<n>` (absolute path from the main checkout), a builder, and a status file `.claude/lanes/<n>.json`.
- **Status file:** `{"issue", "branch", "worktree", "phase", "builder", "sha", "round", "ci_attempts", "pr", "started", "updated"}`. `phase` is one of `build`, `verify`, `ready-to-ship`, `shipping`, `merged`, `awaiting-human`, `blocked`, `parked`. Rewrite it at every change, so a crashed run can see where each lane stood.
- **Friction log:** tag each item with its lane's issue, so L5 can reflect on one lane's friction.
- **Log:** append one line per event to `.claude/lanes/lanes.log`: `<UTC ISO time> #<n> <event> <detail>`. Events: `run` (at the start, with no `#<n>`, as `run lanes=<N> checkpoint_lanes=<k> triage=<count> skill=<sha> main=<sha> …` followed by picked, overlapping and lost; see L1), `start` (resume or ready), `report` (builder report, SHA), `round <k>` (QA and review verdicts), `ci <attempt> pass|fail|rerun`, `update clean|conflict`, `merged <PR>`, `prod ok|broken`, `awaiting-human <PR>`, `blocked <reason>`, `reflect <rows>` (the tracker rows a lane's close added or bumped, L5), `digest triage=<count>` (a triage digest posted at a lane close, L5), `refill` (after a lane closes: held, picked, overlapping, waiting, lost, skipped-lost), `refill none: clean start (#<pr> …)`, `refill none: clean-start check failed (<why>)` or `refill failed <why>`, `checkpoint (<reason>) skill=<sha>` (a checkpoint, logged last in it, L5), `held-refused <lane> <picker message>` (a held issue the refill's picker refused; see L5), `port-clash <details>` (any report that names a port another run held), `checkout <details>` (any damage to a checkout: unknown dirt, a worktree in the wrong state), `closed`. The trial is judged from this file (see `docs/factory.md`).

### L1. Pick
Run step 0. Then run `./factory/next.sh --lanes N` instead of step 1's `./factory/next.sh`:
- Non-zero exit, `preflight`, `empty` or `blocked`: as step 1.
- `lanes`: log the `run` line: `<UTC ISO time> run lanes=<N> checkpoint_lanes=<k> triage=<count> skill=<sha> main=<sha> picked=… overlapping=… lost=…`, with `lanes=` straight after `run` (that's how `factory/lane-close.mjs` finds where this run starts), `checkpoint_lanes=` the `--checkpoint-lanes` value or 6, `triage=` the open triage count, `gh issue list --label factory:triage --state open --limit 1000 --json number --jq length` (the digest refresh measures from it, L5), and `skill=` the commit of the skill this run follows, `git log -1 --format=%h -- .claude/skills/next-task/SKILL.md` in the main checkout (step 0 has just pulled it; if that pull changed the skill file, Read it again before going on, so the run follows the commit it logs), and `main=` the main checkout's commit, `git rev-parse --short HEAD` (the clean-start check, L5, looks at every commit after it). The picker has already labelled each `ready` entry `factory:in-progress` and posted its claim comment, so don't add the label again. `lost` means another picker (a session on another machine, or one run by hand) claimed it or an overlapping issue at the same moment: leave those alone. Unlabelled, `area:factory` and `area:infra` issues run alone (#191): the picker never starts one beside an issue in progress or already picked, nor starts another issue beside one. This first pick has no priority barrier (only refills do, L5) and no `waiting` field. If `lanes` is empty, report that and stop (under `/loop`, the next run picks again). Otherwise open a lane for each entry (L2).

### L2. Open a lane
For issue `<n>`, from the main checkout:
- **Branch:** for `resume`, the existing `t/<n>-*` branch (`git branch -a --list '*t/<n>-*'`), or a new one if none exists; for `ready`, a new `t/<n>-<short-slug>`. New branches start at `main`.
- **Worktree:** if `.claude/lanes/<n>` already exists (a run that crashed), reuse it only if `git -C .claude/lanes/<n> branch --show-current` is this lane's branch, and tell the builder it may hold uncommitted work. If it's on another branch, stop and report it (`checkout` event). Otherwise `git worktree add .claude/lanes/<n> <branch>` (with `-b <branch> main` for a new one). Then `cd .claude/lanes/<n> && pnpm install --frozen-lockfile --prefer-offline`.
- Write its status file (`phase: build`) and log `start`.
- **Builder:** launch it as step 2, adding `WORKTREE: <absolute worktree path>`. Save its id in the status file.

Lanes then run steps 2 and 3 side by side, each on its own: its builder's reports, its verifiers (pinned to its SHA, taken with `git -C <worktree> rev-parse --short HEAD`), and its findings, routed only to its own builder. Verifiers still get their own worktrees (`isolation: "worktree"`). Every lane's e2e has its own ports, build folder and service containers, since they follow the issue number (#80), and only one perf project runs at a time on the machine (the e2e harness's perf lock).

### L3. Ship one lane at a time
A lane that passes step 3 joins the **ship queue** (`phase: ready-to-ship`), in the order lanes get there. Only the lane at the head of the queue ships. The other lanes keep building and verifying meanwhile, but none pushes a PR, merges or checks production until the head lane is done. To ship the head lane (`phase: shipping`):
1. Screenshots as step 4: its builder commits them in its worktree.
2. **Bring it up to date with `main`:** `git -C <worktree> fetch origin`, then `git -C <worktree> merge --no-edit origin/main`. Merge, never rebase: the branch may already be pushed (a resumed lane was pushed when it blocked or was parked), a merge needs no force push, and the PR is squash-merged anyway.
   - **Clean** (log `update clean`): go on. CI tests the merged branch.
   - **Conflict** (log `update conflict`): `git -C <worktree> merge --abort`, then send the builder: "merge origin/main into your branch, resolve the conflicts, run `pnpm check` and the affected e2e specs, commit and report". Then run one more round of step 3 on its new SHA, with the reviewer on the full diff (no BASE) and, for a UI or realtime lane, QA with `SCOPE: full`. It counts toward the lane's 3 rounds; if the lane has none left, it gets exactly one extra round for the conflict resolution. If that round doesn't pass, the lane is **Blocked**.
3. Push, file the decisions and open the PR as step 4, from its worktree (`git -C <worktree> push -u origin HEAD`). Watch CI as step 4, logging each attempt.
4. **Factory changes wait for a human,** as step 4 (`git -C <worktree> diff --name-only origin/main...HEAD`). Such a lane ends `awaiting-human` with no merge and no production check, and the next lane ships.
5. **Merge.** First `git -C <worktree> fetch origin`. If `origin/main` moved since item 2 (a human merged something), repeat item 2, push (`git -C <worktree> push`, a plain push), and wait for CI again; this isn't a failed attempt. Then `gh pr merge <pr> --squash`, **without** `--delete-branch` (the branch is checked out in the lane's worktree, so `gh` can't delete it), and set `phase: merged` at once (its issue is now closed, so a refill must not hold it, L5). Remove `factory:in-progress` as step 4, then `git push origin --delete <branch>` and, in the main checkout, `git pull --ff-only`. Log `merged`.
6. **Verify production** as 4b, before the next lane ships, and log `prod`. If production is broken, stop shipping: follow 4b, and **park** every lane that hasn't shipped. Tell its builder to stop, push its branch from its worktree, comment its progress on the issue, keep `factory:in-progress` so the next run resumes it, and set `phase: parked`. Then end the loop.
7. Close the lane (L5), and ship the next lane in the queue.

### L4. When a lane blocks or fails
- **Blocked:** follow **Blocked** for that lane only: push its branch from its worktree, comment, and swap the labels. Skip its step 4 (`git checkout main`, 5b and the stop): the main checkout never left `main`, and L5 reflects on the lane. A block always counts as friction: add it to the friction log, tagged with the lane's issue. Set `phase: blocked`, log `blocked`, and close the lane (L5). The other lanes carry on, and the ship queue moves on if it was at the head.
- **Builder gone** (SendMessage fails, or it stops answering): launch a fresh builder once in the same worktree, with the issue, branch, findings and `WORKTREE`, and tell it the earlier work is on the branch (and possibly uncommitted in the worktree). If that fails too, the lane is **Blocked**.
- **CI keeps failing at the head of the queue:** after its 3 attempts, the lane is **Blocked**, which frees the queue.
- **The coordinator crashed:** the next lanes run's picker returns those issues as `resume`, and L2 reuses their worktrees.

### L5. Close a lane
Once a lane is `merged`, `awaiting-human` or `blocked`:
- **Reflect on this lane** first (#277), if the friction log has items for it or the lane is blocked: run 5b's tracker update now for that lane's items alone, with the same scoring, dedupe and Rejected rules, adding or bumping **at most 3** rows, each evidence sub-bullet naming the lane's issue. Read the tracker body fresh just before writing (`gh issue list --label factory:proposals --state open --json number,body`), since a human may have edited it, and write it back once (`gh issue edit <tracker> --body-file …`), so the update shows in the tracker's edit history at once rather than at the end of the run. Never tick a box. Log `reflect` on the lane's issue with each row as `R<id> new|bumped`, and keep the list for L6. Do this before anything else in L5: before `closed` is logged and the status file deleted, so a crash meanwhile leaves the lane visibly unclosed rather than its reflection silently lost, and before the refill, whose step 0 also rewrites the tracker.
- Remove its verifiers' worktrees as step 5, only for the agent ids launched for this lane.
- Remove its worktree with `git worktree remove .claude/lanes/<n>`, **without** `--force`. If git refuses (uncommitted changes), leave it, and log and report it (`checkout` event). For a merged lane, then delete the local branch: `git branch -D <branch>`. Keep the branch of an `awaiting-human` or `blocked` lane; it has been pushed.
- Never remove any other path: no other lane's worktree, nothing under `.claude/worktrees/` that another lane or session launched, and no `git worktree prune`.
- Log `closed`, and delete its status file.
- **Pull and check for a clean start** (#305), unless production is broken (L3 item 6) or refills stopped earlier in this run (a failed refill, check or helper, or a clean start). First **run step 0 again, except taking the run lock** (this session already holds it): the clean check and `git pull --ff-only` on the main checkout (which never leaves `main`), then filing approved proposals. Why: the picker answers `preflight` while the tracker has rows to file (#173), so without filing the free lane would stay empty; filing only touches GitHub and the main checkout, which no lane uses, so it can't disturb the open lanes; and an approval gets filed as soon as in a single-lane run. If a step-0 check fails: log `refill failed <why>`, report it, skip the clean-start check, and stop refilling for the rest of this run.
  Then, from the main checkout: `node factory/lane-close.mjs --clean-start --log .claude/lanes/lanes.log`. It lists the commits the main checkout has gained since the `main=` on this run's `run` line (`git log --first-parent <main>..HEAD`: this pull's, and those L3 item 5's pull brought in after a merge), reads each one's PR from its `(#<n>)` subject, fetches it with `gh pr view <n> --json number,state,body,mergeCommit` (GET only), and prints `{"run_main", "checked", "clean_start": [<PR numbers>]}`: the PRs that need a clean start, by the rule in [Changes that need a clean start](#changes-that-need-a-clean-start). It runs before the checkpoint helper below, so a clean-start change to that helper is never read through it in a run that would go on refilling. A non-empty `clean_start`: log `refill none: clean start (#<pr> …)` on the lane's issue. A non-zero exit (no `main=` on the run line, `git` or `gh` failed or one call took over 60 s, a commit that names no PR, or a PR that isn't that commit's merged PR, which is also what a PR merged too recently for GitHub to serve looks like), or anything printed but an object with a `clean_start` array: log `refill none: clean-start check failed (<message>)`; not knowing counts as a clean start. Either way, report it and stop refilling for the rest of this run: the open lanes drain, lanes closing later skip this bullet and the refill, but still ask the helper and take a checkpoint when one falls due.
- **Ask the helper**, after logging `closed` (it counts those lines) and after the clean-start check: from the main checkout, `node factory/lane-close.mjs --log .claude/lanes/lanes.log --triage <count>`, with the open triage count taken as in L1. It prints one JSON object: `run_started` (this run's `run` line), `since` and `since_event` (this run's last `checkpoint` line, or the `run` line if it has none), `closed` (distinct lanes closed since then), `checkpoint_lanes`, `elapsed_min` (since then), `checkpoint_wall_min`, `checkpoint` (true once `closed` reaches `checkpoint_lanes` or `elapsed_min` reaches `checkpoint_wall_min`), `checkpoint_reason` (`<k> closed lanes`, `4 h wall time`, both joined by ` and `, or `null`), `triage_base` and `digest`.
  - `digest: true` (the open triage count grew by 10 or more since this run's last `digest` line, or since the `run` line's `triage=`) and `checkpoint: false`: add the triage digest to your output now, as step 5 describes, and log `digest triage=<count>` on the lane's issue. With `checkpoint: true`, the checkpoint posts it (below).
  - A non-zero exit (no `run lanes=` line in the log, a bad time or `checkpoint_lanes=` on the last one, or a bad time on this run's last `checkpoint` line; it never falls back to an earlier run's or checkpoint's line), or an answer missing any of the fields above (say, a helper changed under a draining run): log `refill failed lane-close: <message>`, report it, don't refill again in this run, and take no checkpoint at this close. L6 writes everything when the open lanes have closed.
- **Refill** (#192), unless production is broken (L3 item 6) or refills have stopped (above, or earlier in this run): fill the free lanes now, without waiting for the open ones, and also when no other lane is open.
  1. **At a checkpoint, re-read the skill** (`checkpoint: true`): `git log -1 --format=%h -- .claude/skills/next-task/SKILL.md` in the main checkout gives the commit of the skill on `main` now (the pull above has just updated it). If it differs from the commit on the `run` line or this run's last `checkpoint` line, Read `.claude/skills/next-task/SKILL.md` from the main checkout in full, and from here on follow it in place of the text loaded at the run's start, starting with this refill; a lane already in a step finishes that step as it began. Keep the commit for the `checkpoint` line (below).
  2. Run `./factory/next.sh --lanes N --holding <a,b,…>`, with the issue of every open lane whose phase is `build`, `verify`, `ready-to-ship` or `shipping`, going by phase alone. A `merged` lane (checking production) holds nothing: its issue is closed and its code is on `main` (L3 item 5 sets `merged` right after `gh pr merge`); if no open lane holds an issue, leave `--holding` out (so a lane checking production doesn't count toward N). The held issues take up their lanes and hold their areas: the picker never returns one, and never starts an issue overlapping one. It fills every free lane, including any an earlier refill left empty, and still resumes in-progress issues the run doesn't hold (a crashed earlier run's), whatever their priority. **Priority barrier** (#276): after the resumes, it fills one effective priority at a time, best first, and stops at the first priority where a ready issue can't start beside the open lanes (it overlaps one, or runs alone while any lane is open) and a lane is still free. Issues at that priority that fit still start, side by side; nothing of a lower priority starts, so the remaining free lanes stay idle until the waiting issue can start (a run-alone one only once no open lane holds an issue: a refill that leaves `--holding` out, which has no barrier, or else the next run's first pick starts it). The answer's `waiting` lists those issues, `[{"number", "priority", "reason"}]` with reasons `runs alone`, `#<n> runs alone`, `shares area:<x> with #<n>` or `shares an e2e port block with #<n>`, and is `[]` when no lane was left idle by the barrier, or when every waiting entry named a pick that was then lost (see `lost`). An entry whose reason names an issue in `lost` is dropped: that issue never started, so the dropped one can start on the next refill.
     **Never resume an issue this run lost.** Skip any `resume` entry whose issue this run's `run` or `refill` lines list under `lost`: another picker won it (and may still be working on it), or its claim failed. Leave that lane free (it still holds its areas, since it's in progress), and don't touch its labels or comments. Log `refill` on the issue of the lane that closed, with `held`, the new lanes, `overlapping`, `waiting` (each as `#<n> <priority> <reason>`, or `none`), `lost` and `skipped-lost` (`picked none` when no lane opens). Then open a lane for each remaining entry (L2, which logs `start`). With `lanes` empty (or `empty` or `blocked`, which only a pick without `--holding` can answer), the free lanes stay closed until another lane closes and refills. If no lane is open after this pick, the run is over: go to L6, without the checkpoint (L6 writes it all); for `empty` or `blocked`, also end the loop under `/loop`, as step 1 does.
     If the picker exits non-zero (an unreadable tracker, or a held issue no longer open and in progress) or answers `preflight` again: log `refill failed <why>`, report it, and don't refill again in this run. The open lanes carry on, and the run ends when they close (the checkpoint below still runs, at this close and later ones). For a held issue the picker refused (someone closed it or removed its `factory:in-progress` mid-run), also log `held-refused` on that lane's issue, naming the lane and quoting the picker's message (not a `checkout` event: no checkout was damaged), and add it to the friction log, so the report and 5b show the cause, not just `refill failed`.
- **Checkpoint** (#305), when the helper said `checkpoint: true` and a lane is still open (with none open, the run is over: go to L6, which writes it all). Take it after the refill, so no free lane waits for it, and also when refills stopped at this close or earlier (a failed refill, check or helper, or a clean start). A broken production takes none: L3 item 6 parks every lane and ends the run. Without the refill's item 1, the skill stays as it was: a clean-start change must not apply to this run. Then: report one block per lane closed since `since` (as in step 5) and a checkpoint line (the checkpoint's reason, the lanes and refills since `since`, the wall time from the `run` line, and `Skill: <commit>`, the commit the refill's item 1 found, or else the one on the `run` line or this run's last `checkpoint` line); post the triage digest by step 5's rule and log `digest triage=<count>` if you posted it; run **5b. Reflect** for friction since `since` that no lane's update covered, as L6 does; then log `checkpoint (<checkpoint_reason>) skill=<commit>` on the lane's issue. Log it last: the helper counts from it, so a crash before it means the next close takes the checkpoint again rather than losing it.
- **If no lane is open now** (the refill opened none, or refills have stopped), the run is over: go to L6.

### L6. Report
When every lane is closed (or parked) and nothing more will start, report one block per lane closed since the last checkpoint (or all of them, if there was none), as in step 5, then a line for the run: the lanes, the refills (and any left empty), the order they shipped in, the wall time from the `run` line, each checkpoint with its reason and skill commit, and why the run ended (the picker started nothing: `empty`, `blocked` or no lane it could start; a clean start, naming the PRs; a failed check or refill; a broken production). The triage digest (step 5's rule) runs once more for the whole run. **5b. Reflect** runs once more too, but each lane's own friction was already written at its close (L5), and friction before the last checkpoint at that checkpoint: list the `reflect` rows since the last checkpoint in the report, then propose at most 3 more, only for friction since the last checkpoint that no lane's update covered: patterns across lanes, refill failures, parked lanes and a production incident. Don't bump a row again for evidence a lane's or checkpoint's update already added. If no friction is left, skip the proposals, but still list the rows.

### Changes that need a clean start
A factory PR merged during a lanes run reaches it whenever the main checkout pulls `main`: after a merge (L3 item 5) and in L5's step 0. From then on the picker and `factory/lane-close.mjs` run from the new code, and a checkpoint re-reads this skill. So L5 checks for a clean start right after its pull, before it runs either. Most changes are fine mid-run. Some aren't, because the open lanes, the log and the status files were written under the old rules. A PR **needs a clean start** when it changes:
- the `run` line, or another `lanes.log` event's name or the fields the helper or this procedure reads from it (`run`, `checkpoint`, `closed`, `digest`, `refill` and its `lost`);
- the lane status file (`.claude/lanes/<n>.json`: its fields or phases), the lanes' worktree or branch layout, or the run lock (`scripts/run-lock.mjs`, `factory-run.lock`);
- the command line, output fields, statuses or exit codes of `factory/next.sh --lanes` or `factory/lane-close.mjs`, or the claim comment format.

Wording and rules in this skill or `docs/factory.md`, agent definitions, picker rules that keep its interface, CI, and knob values don't. When in doubt, it does: the cost is a drained run, which is how every run ended before #305. Step 4 puts the answer in the PR body as a line of its own, copied exactly. The check (`factory/lane-close.mjs --clean-start`) reads it so that every doubt drains (owner's rule, #305):
- **Only the exact line means no.** A PR body says no only if one of its lines, trimmed of leading and trailing whitespace, is exactly `Needs clean start: no` (case-sensitive, nothing else on the line), and no other line mentions `Needs clean start` (in any case or formatting, or as `needs a clean start`). Anything else that mentions it means yes: the value `yes`, another value, a typo, `No.`, `no (wording only)`, backticks, bold, a list marker, struck text, or an exact `no` line alongside a `yes` line. The factory writes the line from step 4, so its `no` PRs read as no; a hand-written or slipped line only costs one drained run.
- **No line mentions it.** A PR that touches step 4's factory paths or `scripts/run-lock.mjs` (in any case, by the raw paths `git diff-tree -z --no-renames` gives against the commit's first parent, so a quoted name or either side of a rename counts) needs a clean start (an owner's hand-made factory PR has no line); any other PR doesn't.
- **Which PRs.** Exactly the commits on `main` after the `main=` on the `run` line, each matched to its PR by the `(#<n>)` at the end of its subject (or `Merge pull request #<n>`) and confirmed by that PR's merge commit. A commit with no PR, one GitHub doesn't confirm yet, or any one `git` or `gh` call that takes more than 60 s (the limit is per call) fails the check, and the run drains.
