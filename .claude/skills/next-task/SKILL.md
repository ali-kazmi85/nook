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
- `ready` → `gh issue edit <n> --add-label factory:in-progress`, then `git checkout -b t/<n>-<short-slug>`. Keep the branch name within 33 characters: Vercel shortens a longer branch's preview alias with a hash, and the preview e2e (step 2) can't predict it.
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
- `PREVIEW_E2E: n/a` although a `CRITERIA` row mentions a deployed, preview or production build, Vercel or `wss://` (a case-insensitive word match: it can only ask a question, never skip a check) → send it back once: "report `needed`, or say why no deployed build is involved". A report with no `PREVIEW_E2E` line is sent back the same way.
- `PREVIEW_E2E: needed` → run the **Preview e2e** below, then go on to step 3 once the builder reports `pass` at its current SHA. `n/a (<why>)` or `skipped (<reason>)` → go on to step 3 (after the checks above). `fail` → **Blocked**, with its NOTES.

### Preview e2e
For a task whose criteria depend on a deployed build, the builder runs the e2e against the branch's own Vercel preview before QA (#166): local runs can't exercise Vercel's routing, headers or gateway (#24, #67). The **preview push** that gets that preview is a plain push of the task branch, with no PR. Apart from **Blocked**, which pushes a branch as the task stops, it's the only push before step 4 (in a lanes run, before the lane ships, L3). Each time a builder report says `PREVIEW_E2E: needed`:
1. **Skip** it, telling the builder to report `PREVIEW_E2E: skipped (<reason>)`, if any of these holds:
   - `test -s ~/.config/nook/vercel-bypass` fails: the bypass secret isn't on this machine (owner action). Never read or print that file;
   - the **build-chain check** prints anything: `git diff --name-only origin/main...HEAD -- vercel.json package.json pnpm-lock.yaml pnpm-workspace.yaml '*.npmrc' '*.pnpmfile.cjs' 'apps/*/package.json' 'packages/*/package.json' '*tsconfig*.json' '*vite.config.*' '*postcss.config.*' '*.postcssrc*' '*babel.config.*' '*.babelrc*' scripts/bundle-budget.mjs scripts/security-headers.mjs scripts/vercel-output.mjs scripts/vercel-output-plan.mjs apps/api/drizzle apps/api/drizzle.config.ts apps/api/src/db`. Why: the preview build runs unreviewed code with the preview's credentials: `vercel.json` runs `pnpm install` (which loads `.npmrc` and `.pnpmfile.cjs`, and runs the install scripts the manifests and lockfile allow, a new dependency's included) and `pnpm build:vercel`, which loads the Vite config (with any PostCSS or Babel config) and its scripts, resolves imports through the tsconfig files, writes the build output, and migrates the shared Neon `dev` branch (`apps/api/src/db/deploy-migrate-cli.ts` and what it imports, `apps/api/drizzle/`); a migration a preview has applied can't be edited afterwards (docs/architecture.md, "Preview builds migrate the shared `dev` branch"), and `apps/api/src/db` is also the data layer the preview's API then runs against that branch. A file the build starts to run that isn't in this list is in doubt, and in doubt the step is skipped;
   - `node scripts/preview-url.mjs <branch>` exits non-zero: the preview URL can't be predicted (its message says why, e.g. a resumed branch over 33 characters).

   A skipped preview e2e isn't friction; say in the PR body what the deployed criteria rely on instead (QA, CI).
2. Note `git rev-parse HEAD` as the **preview SHA**, then make the preview push of exactly that commit, so nothing committed after the checks goes with it: `git push origin <preview SHA>:refs/heads/<branch>` (a plain push, never forced; no `-u`). Never `gh pr create` here. Count it: in a lanes run, the status file's `preview_pushes` and a `preview <sha> pushed` log line; in a single-lane run, an issue comment starting `<!-- factory-preview-push -->` (`Preview push <k> of 3: <sha>`). A resumed run, in either mode, first counts both: this issue's `preview … pushed` lines anywhere in `lanes.log` (earlier runs' too) and those comments, and takes the larger, so a crash doesn't reset the limit; a count it misses only allows an extra push, never an unsafe one.
3. Wait for the `Vercel` status on the preview SHA, read-only, as 4b does: `gh api repos/{owner}/{repo}/commits/<preview SHA>/status --jq '.statuses[] | select(.context=="Vercel") | .state'`, every 30 s for up to 15 min. `failure` or `error`, or no `success` by 15 min → **Blocked**: the build log behind the status's `target_url` needs the owner's Vercel login.
4. Send the builder (SendMessage) `PREVIEW: <the URL preview-url.mjs printed> SHA: <preview SHA>`. It runs `E2E_BASE_URL=<url> E2E_EXPECT_VERSION=<sha> VERCEL_AUTOMATION_BYPASS_SECRET="$(cat ~/.config/nook/vercel-bypass)" pnpm test:e2e` (builder.md, **Preview e2e**).
5. Its report: `pass (<url> @ <sha>)` with the preview SHA → go on. `needed` again (it fixed a preview failure in a new commit) → repeat from item 1. Still not `pass` after the third preview push, or `fail` → **Blocked**. Each preview e2e failure goes in the friction log.

Safety: the bypass secret is only ever passed inside the builder's command as `"$(cat ~/.config/nook/vercel-bypass)"`, never printed, logged, put in a file, a brief or a report, or committed. Inside the run only the test runner's own requests (Node's `fetch`) send it; the browser contexts carry the bypass cookie the global setup gets with it, and a run against a preview keeps no trace (`apps/web/playwright.config.ts`), since Playwright writes a failed request's headers into its errors and traces. Nothing a preview push sends may change shared state beyond the preview itself: hence the build-chain check in item 1. The preview e2e never targets production: the #67 guard refuses production's host and `git-main` alias when the config loads (`e2eTarget`, `scripts/e2e-target.mjs`), and any deployment whose `/api/health` doesn't report `preview` before a board is created (`checkTargetEnvironment`, from `apps/web/e2e/remoteTarget.ts`); `preview-url.mjs` only ever prints a branch alias that passes `e2eTarget`. Nobody POSTs to production, and agents still never run `pnpm dev`, `pnpm start` or `pnpm db:migrate`. A preview e2e creates boards in the preview's database (the Neon `dev` branch every preview and local development share) and spends Redis commands from a quota production may share (#130), so only one runs at a time on the machine (L2), once per request, with no repeats.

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
   - **Start the next round only when** both of this round's verifiers have reported (or only the reviewer, for non-UI tasks), **and** the builder has reported after receiving the last batch, **and** any `PREVIEW_E2E: needed` in that report has passed through step 2's **Preview e2e** (a fix that touches a deployed-build criterion, or a preview-only finding). Never run two rounds' verifiers at once.

   If SendMessage is unavailable or the builder is gone, launch a fresh `builder` with the issue, the branch, and the findings. Tell it the earlier work is already committed on the branch.

After 3 rounds without both passing, go to **Blocked** with the outstanding findings.

## 4. Ship
- If QA listed screenshots, have the builder copy the ones worth keeping into `docs/screenshots/` and commit them (`docs(qa): … (#<n>)`). Give it the source path and target name for each.
- `git push -u origin HEAD` (a plain push if a preview push already published the branch).
- **File the decisions** once, from the builder's final report: for each `DECISIONS` item, `gh issue create --label factory,factory:triage[,area:<the issue's area>] --title "Decision: <title>" --body …`. First check for an issue with exactly that title, open or closed, so a resumed run doesn't file it twice: `gh issue list --label factory --state all --limit 500 --json number,title --jq '.[] | select(.title == "Decision: <title>") | .number'`. If it prints a number, use that issue instead of filing. The body gives the options, the trade-off, the default #<n> ships, and the cost to change it, and ends with `From #<n>.` Keep the numbers for the PR and the report (step 5). If a CI fix report later adds `DECISIONS` items, file the new ones the same way and add them to the PR body.
- `gh pr create --title "<conventional title> (#<n>)" --body` with:
  - `Closes #<n>`
  - a summary
  - the builder report's full `CRITERIA` table (criterion → test → code path checked), in the wording of its `CRITERIA_SOURCE`, so the `n/a` rows can be audited. If the criteria came from a proposed-criteria comment, link it (`CRITERIA_SOURCE`)
  - the gate results, including the preview e2e (`pass (<url> @ <sha>)`, or why it was `n/a` or `skipped`)
  - QA evidence, with every screenshot **embedded as an inline image** so it renders in the PR: `![<what it shows>](https://github.com/<owner>/<repo>/blob/<head-sha>/docs/screenshots/<file>.png?raw=true)`. Use the pushed commit SHA (`git rev-parse HEAD`), not the branch name, which is deleted on merge. Don't just list paths.
  - the reviewer verdict
  - **Decisions:** one line per `DECISIONS` item: the default shipped and its "Decision:" issue (`#<k>`). Omit the section if there were none
- `gh pr checks --watch --fail-fast`. CI runs the full e2e suite, the only full run after the builder's first report (QA runs affected specs only), so it stays the gate: no merge until CI passes. If CI fails, get the failing logs (`gh run view --log-failed`).
  - **Perf test only** (`[perf]` FPS assertion): CI runners vary a lot. All-on-screen FPS is usually 38 to 59 for the same code, and occasionally as low as 29 on a slow runner. Playwright already retries once on CI (`retries: 1`), so a failure means two slow samples on the same runner. First re-run the failed job once on a fresh runner (`gh run rerun <run-id> --failed`), and compare against the same metric in main's last few CI runs (`gh run view <id> --log | grep -oE "(all on screen|at 50%)[^\"]*FPS[^\"]*ms"`). Send it to the builder only if it fails again, or lands clearly below main's range.
  - **Anything else:** send the logs to the builder, push its fix, and watch again.
  - Max 3 attempts (a perf re-run counts), then **Blocked**.
- **Factory changes wait for a human.** If the branch touches the factory itself (`git diff --name-only origin/main...HEAD | grep -E '^(\.claude/|factory/|\.github/|CLAUDE\.md$|docs/factory\.md$)'` prints anything), don't merge. Instead:
  - `gh pr edit --add-label factory:needs-human-merge`, and add a PR comment listing the factory files it changes.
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
- a preview e2e failure (step 2)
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

In a lanes run, this runs per lane as each lane closes, and once more at the end for what no lane covered (L5, L6).

Then stop. Under `/loop`, the next iteration picks up the next task with a fresh builder.

## Blocked
1. If the branch has commits, push it (`git push -u origin HEAD`, which also works for a branch a preview push already published). Don't open a PR.
2. `gh issue comment <n>` stating exactly what's needed (a decision with no safe default, with its options; a secret name, an account action, or unresolved findings) and what's done so far. If the builder's last report had `DECISIONS` and step 4 hasn't filed them yet, list them in this comment instead of filing them. If step 4 already filed them, link the filed "Decision:" issues.
3. `gh issue edit <n> --add-label factory:blocked --remove-label factory:in-progress`.
4. `git checkout main`, report it, run **5b. Reflect** (a blocked run always counts as friction), and stop. The next run will pick another task.

## Lanes (`--lanes N`)
Only when the run was started with `--lanes N` (N from 2 to 9; start with 2), optionally with `--cap <k>` (k from 1 to 99) to override the run's lane cap; any other `--cap` is a usage error: report it and stop before step 0. Without `--lanes`, the steps above are the whole procedure. A lanes run works on up to N issues at once, one **lane** each. A lane that closes while others are still open is refilled at once with a new pick (L5, #192), until the run reaches its **run cap** (#277): `k` closed lanes (default 6, counting merged, awaiting-human and blocked lanes) or 4 hours from its `run` line, whichever comes first (reversible defaults: `RUN_LANE_CAP` and `RUN_WALL_CAP_MIN` in `factory/lane-close.mjs`, which L5 runs). The run ends when every lane has closed: shipped, awaiting a human merge or blocked, with nothing left for the picker to start beside the lanes still open, or no refill since the cap was reached. Under `/loop`, the next run then starts fresh. Each lane follows steps 2 to 5 as written, except where this section says otherwise.

**Always:**
- **The main checkout stays on `main`, clean.** Never check a task branch out there, and no builder works there. Run `git` for a lane with `git -C <its worktree>`, and `gh pr …` from its worktree.
- **One lane, one of each:** an issue, a branch `t/<n>-<slug>`, a worktree at `.claude/lanes/<n>` (absolute path from the main checkout), a builder, and a status file `.claude/lanes/<n>.json`.
- **Status file:** `{"issue", "branch", "worktree", "phase", "builder", "sha", "round", "ci_attempts", "preview_pushes", "pr", "started", "updated"}`. `phase` is one of `build`, `verify`, `ready-to-ship`, `shipping`, `merged`, `awaiting-human`, `blocked`, `parked`. Rewrite it at every change, so a crashed run can see where each lane stood.
- **Friction log:** tag each item with its lane's issue, so L5 can reflect on one lane's friction.
- **Log:** append one line per event to `.claude/lanes/lanes.log`: `<UTC ISO time> #<n> <event> <detail>`. Events: `run` (at the start, with no `#<n>`, as `run lanes=<N> cap=<k> triage=<count> …` followed by picked, overlapping and lost; see L1), `start` (resume or ready), `report` (builder report, SHA), `preview <sha> pushed|pass|fail|skipped <reason>` (step 2's **Preview e2e**), `round <k>` (QA and review verdicts), `ci <attempt> pass|fail|rerun`, `update clean|conflict`, `merged <PR>`, `prod ok|broken`, `awaiting-human <PR>`, `blocked <reason>`, `reflect <rows>` (the tracker rows a lane's close added or bumped, L5), `digest triage=<count>` (a triage digest posted at a lane close, L5), `refill` (after a lane closes: held, picked, overlapping, waiting, lost, skipped-lost), `refill none: run cap reached (<which>)` or `refill failed <why>`, `held-refused <lane> <picker message>` (a held issue the refill's picker refused; see L5), `port-clash <details>` (any report that names a port another run held), `checkout <details>` (any damage to a checkout: unknown dirt, a worktree in the wrong state), `closed`. The trial is judged from this file (see `docs/factory.md`).

### L1. Pick
Run step 0. Then run `./factory/next.sh --lanes N` instead of step 1's `./factory/next.sh`:
- Non-zero exit, `preflight`, `empty` or `blocked`: as step 1.
- `lanes`: log the `run` line: `<UTC ISO time> run lanes=<N> cap=<k> triage=<count> picked=… overlapping=… lost=…`, with `lanes=` straight after `run` (that's how `factory/lane-close.mjs` finds where this run starts), `cap=` the `--cap` value or 6, and `triage=` the open triage count, `gh issue list --label factory:triage --state open --limit 1000 --json number --jq length` (the digest refresh measures from it, L5). The picker has already labelled each `ready` entry `factory:in-progress` and posted its claim comment, so don't add the label again. `lost` means another picker (a session on another machine, or one run by hand) claimed it or an overlapping issue at the same moment: leave those alone. Unlabelled, `area:factory` and `area:infra` issues run alone (#191): the picker never starts one beside an issue in progress or already picked, nor starts another issue beside one. This first pick has no priority barrier (only refills do, L5) and no `waiting` field. If `lanes` is empty, report that and stop (under `/loop`, the next run picks again). Otherwise open a lane for each entry (L2).

### L2. Open a lane
For issue `<n>`, from the main checkout:
- **Branch:** for `resume`, the existing `t/<n>-*` branch (`git branch -a --list '*t/<n>-*'`), or a new one if none exists; for `ready`, a new `t/<n>-<short-slug>`, within 33 characters as in step 1. New branches start at `main`.
- **Worktree:** if `.claude/lanes/<n>` already exists (a run that crashed), reuse it only if `git -C .claude/lanes/<n> branch --show-current` is this lane's branch, and tell the builder it may hold uncommitted work. If it's on another branch, stop and report it (`checkout` event). Otherwise `git worktree add .claude/lanes/<n> <branch>` (with `-b <branch> main` for a new one). Then `cd .claude/lanes/<n> && pnpm install --frozen-lockfile --prefer-offline`.
- Write its status file (`phase: build`) and log `start`.
- **Builder:** launch it as step 2, adding `WORKTREE: <absolute worktree path>`. Save its id in the status file.

Lanes then run steps 2 and 3 side by side, each on its own: its builder's reports, its verifiers (pinned to its SHA, taken with `git -C <worktree> rev-parse --short HEAD`), and its findings, routed only to its own builder. Verifiers still get their own worktrees (`isolation: "worktree"`). Every lane's e2e has its own ports, build folder and service containers, since they follow the issue number (#80), and only one perf project runs at a time on the machine (the e2e harness's perf lock). **One preview e2e at a time:** a lane's preview push (step 2's **Preview e2e**, from its worktree: `git -C <worktree> rev-parse HEAD`, the build-chain check and the push with `git -C <worktree>` in place of `git`) may happen while the lane builds, but send `PREVIEW:` to one builder at a time, and to the next only after that builder has reported: every run creates boards through the same IP, inside the API's per-IP creation limit. Log each step as `preview`. The lane's phase stays `build` or `verify`.

### L3. Ship one lane at a time
A lane that passes step 3 joins the **ship queue** (`phase: ready-to-ship`), in the order lanes get there. Only the lane at the head of the queue ships. The other lanes keep building and verifying meanwhile, but none opens a PR, merges or checks production until the head lane is done. Apart from **Blocked** and parking, which push a branch as its lane stops, the only push a lane makes before it reaches the head is a preview push (step 2's **Preview e2e**): a plain push of its branch, with no PR, that only gets Vercel to build a preview. It needs no rule of its own anywhere else: item 2 merges rather than rebases, and **Blocked**, parking and L5 push or keep a branch whether or not it was pushed before. To ship the head lane (`phase: shipping`):
1. Screenshots as step 4: its builder commits them in its worktree.
2. **Bring it up to date with `main`:** `git -C <worktree> fetch origin`, then `git -C <worktree> merge --no-edit origin/main`. Merge, never rebase: the branch may already be pushed (a preview push, or a resumed lane pushed when it blocked or was parked), a merge needs no force push, and the PR is squash-merged anyway.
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
- **Check the run cap and the digest**, after logging `closed` (the helper counts those lines): from the main checkout, `node factory/lane-close.mjs --log .claude/lanes/lanes.log --triage <count>`, with the open triage count taken as in L1. It prints one JSON object: `closed` (distinct lanes closed since this run's `run` line), `cap`, `elapsed_min`, `cap_reached` (`<k> closed lanes`, `4 h wall time`, both joined by ` and `, or `null`), `refill` (false once either cap is reached), `triage_base` and `digest`.
  - `digest: true` (the open triage count grew by 10 or more since this run's last `digest` line, or since the `run` line's `triage=`): add the triage digest to your output now, as step 5 describes, and log `digest triage=<count>` on the lane's issue.
  - `refill: false`: log `refill none: run cap reached (<cap_reached>)` on the lane's issue, and don't refill. The open lanes carry on; when none is left, go to L6.
  - A non-zero exit (no `run lanes=` line in the log, or a bad time or `cap=` on the last one; it never falls back to an earlier run's line): log `refill failed lane-close: <message>`, report it, and don't refill again in this run.
- **Refill** (#192), unless production is broken (L3 item 6), the run cap is reached, or an earlier refill in this run failed: if any other lane is still open, fill the free lanes now, without waiting for the open ones. If none is, the run is over: go to L6.
  1. **Run step 0 again, except taking the run lock** (this session already holds it): the clean check and `git pull --ff-only` on the main checkout (which never leaves `main`), then filing approved proposals. Why: the picker answers `preflight` while the tracker has rows to file (#173), so without filing the free lane would stay empty; filing only touches GitHub and the main checkout, which no lane uses, so it can't disturb the open lanes; and an approval gets filed as soon as in a single-lane run.
  2. Run `./factory/next.sh --lanes N --holding <a,b,…>`, with the issue of every open lane whose phase is `build`, `verify`, `ready-to-ship` or `shipping`, going by phase alone. A `merged` lane (checking production) holds nothing: its issue is closed and its code is on `main` (L3 item 5 sets `merged` right after `gh pr merge`); if no open lane holds an issue, leave `--holding` out (so a lane checking production doesn't count toward N). The held issues take up their lanes and hold their areas: the picker never returns one, and never starts an issue overlapping one. It fills every free lane, including any an earlier refill left empty, and still resumes in-progress issues the run doesn't hold (a crashed earlier run's), whatever their priority. **Priority barrier** (#276): after the resumes, it fills one effective priority at a time, best first, and stops at the first priority where a ready issue can't start beside the open lanes (it overlaps one, or runs alone while any lane is open) and a lane is still free. Issues at that priority that fit still start, side by side; nothing of a lower priority starts, so the remaining free lanes stay idle until the waiting issue can start (a run-alone one only once no open lane holds an issue: a refill that leaves `--holding` out, which has no barrier, or else the next run's first pick starts it). The answer's `waiting` lists those issues, `[{"number", "priority", "reason"}]` with reasons `runs alone`, `#<n> runs alone`, `shares area:<x> with #<n>` or `shares an e2e port block with #<n>`, and is `[]` when no lane was left idle by the barrier, or when every waiting entry named a pick that was then lost (see `lost`). An entry whose reason names an issue in `lost` is dropped: that issue never started, so the dropped one can start on the next refill.
  3. **Never resume an issue this run lost.** Skip any `resume` entry whose issue this run's `run` or `refill` lines list under `lost`: another picker won it (and may still be working on it), or its claim failed. Leave that lane free (it still holds its areas, since it's in progress), and don't touch its labels or comments. Log `refill` on the issue of the lane that closed, with `held`, the new lanes, `overlapping`, `waiting` (each as `#<n> <priority> <reason>`, or `none`), `lost` and `skipped-lost` (`picked none` when no lane opens). Then open a lane for each remaining entry (L2, which logs `start`). With `lanes` empty (or `empty` or `blocked`, which only a pick without `--holding` can answer), the free lanes stay closed until another lane closes and refills.
  4. If a step-0 check fails, or the picker exits non-zero (an unreadable tracker, or a held issue no longer open and in progress) or answers `preflight` again: log `refill failed <why>`, report it, and don't refill again in this run. The open lanes carry on, and the run ends when they close. For a held issue the picker refused (someone closed it or removed its `factory:in-progress` mid-run), also log `held-refused` on that lane's issue, naming the lane and quoting the picker's message (not a `checkout` event: no checkout was damaged), and add it to the friction log, so the report and 5b show the cause, not just `refill failed`.

### L6. Report
When every lane is closed (or parked), report one block per lane, as in step 5, then a line for the run: the lanes, the refills (and any left empty), the order they shipped in, the wall time from the `run` line, and the run cap if it stopped the refills (which one). The triage digest (step 5's rule) runs once more for the whole run. **5b. Reflect** runs once more too, but each lane's own friction was already written at its close (L5): list those `reflect` rows in the report, then propose at most 3 more, only for friction no lane's update covered: patterns across lanes, refill failures, parked lanes and a production incident. Don't bump a row again for evidence a lane's update already added. If no friction is left, skip the proposals, but still list the rows.
