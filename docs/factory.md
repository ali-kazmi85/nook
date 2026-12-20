# The Nook software factory

Claude Code builds Nook one backlog task at a time. The main session acts as a thin coordinator. A fresh `builder` subagent implements each task, and independent `qa` and `reviewer` subagents verify it, so the quality of task 28 matches task 1. Each run of `/next-task` takes a GitHub issue all the way to a merged PR. `/loop /next-task` repeats that until the backlog is empty or everything left is blocked.

## Pieces

| Piece | File | Role |
|---|---|---|
| Constitution | `CLAUDE.md` | Stack, rules and conventions loaded by every run |
| Specs | `context/nook-prd.md`, `docs/design/*.png`, `docs/design-system.md`, `docs/architecture.md` | What to build, how it looks, and decisions already made (ADRs) |
| Backlog | GitHub Issues labeled `factory` (source: `factory/backlog.md`) | Tasks with acceptance criteria and `**Depends on:** #n` lines |
| Picker | `factory/next.sh` (tests: `factory/next.test.sh`) | Deterministic choice. First returns `preflight` while a *Pending* row in the proposals tracker is ticked or struck through, so the run files it before any task (even a resumed one); fails rather than skip that check if the tracker can't be read or has no `## Pending` heading. It flags exactly the rows step 0 of the skill files or rejects. Then: resume in-progress work, otherwise the open task with the highest effective priority whose deps are closed (see [Labels](#labels) for priority and tie-breaks). Skips blocked, triage and needs-human-merge issues. Also reports whether the issue has an acceptance-criteria section. With `--lanes N` it picks up to N issues that can run at once, and claims them (see [Lanes](#lanes)); the shared rules live in `factory/pick.jq` and `factory/lanes.jq`, and `factory/lanes.test.ts` tests lanes against a fake `gh` |
| Coordinator | `.claude/skills/next-task/SKILL.md` | The procedure: pick → builder → QA + review → PR → CI → merge → reflect (only after friction). It writes no code. With `--lanes N`, it runs up to N tasks at once, each in its own worktree, and ships them one at a time; `factory/lane-close.mjs` (tests: `factory/lane-close.test.ts`) tells it, from the lanes log, whether a run has reached its cap and whether to post the triage digest again |
| Proposals tracker | The pinned issue labelled `factory:proposals` | Improvements proposed by runs that hit friction, waiting for a human to approve or reject them. See [Reflection](#reflection) |
| Builder | `.claude/agents/builder.md` | Fresh subagent per task. If the issue has no acceptance criteria, first posts proposed ones as an issue comment (or reports blocked if they need a product decision with no safe default; a reversible default it ships and reports, and the coordinator files it as a "Decision:" triage issue); QA and the reviewer then verify against that comment. Implements the issue with tests until the gates pass, runs a self-check (each criterion has a test whose assertion fails when its code path is broken, plus common review findings), and fixes findings routed back to it. Code that parses, rewrites or validates outside input, or controls processes, ships before the first report with generated or table-driven tests over the whole input space, and the report's `INPUT_SPACE` states their coverage for the reviewer; edge cases a verifier's probe found become repo tests. It never pushes or merges |
| Reviewer | `.claude/agents/reviewer.md` | Independent diff review against the issue, CLAUDE.md and ADRs, in its own worktree, including the builder's input-space coverage. Later rounds review only the changes since its last review |
| QA | `.claude/agents/qa.md` | Drives the real app (multi-context for realtime) from its own worktree and build folder, and compares with the design PNGs. Runs only the e2e specs the change affects, never the full suite (see [Who runs the e2e suite](#who-runs-the-e2e-suite)). Rounds after the first re-test only what failed or changed, plus a smoke test. The approved SHA always gets one full-scope QA (every criterion) before shipping |
| CI | `.github/workflows/ci.yml` (created by T01) | `pnpm check` + the full Playwright e2e suite with Postgres and Redis services, on the branch merged with `main`: the gate before merging. On `main`, it skips the checks when the PR's CI already passed on the identical tree (see [What main's CI verifies](#what-mains-ci-verifies)) |
| Production smoke | `.github/workflows/smoke-prod.yml` (#26) | After each successful Vercel deploy of `main` (a `Vercel` commit status on main's head), `pnpm smoke:prod`: the acceptance specs AC-01, AC-02, AC-04 and AC-05 against production. Needs the repository secret `SMOKE_BOARD_SUFFIX`, set to the output of `openssl rand -hex 16` (owner action) |
| Deploy | Vercel Git integration | PR → preview deployment (with a Neon branch). `main` → production |

## Running it

```bash
cd ~/code/nook
claude                      # use auto mode (or acceptEdits) so a loop isn't stalled by prompts
> /next-task                # one task, then stop
> /loop /next-task          # keep going until the loop ends itself (see below)
> /next-task --lanes 2      # up to two tasks at once (see Lanes)
> /loop /next-task --lanes 2
> /next-task --lanes 2 --cap 8   # this run may close 8 lanes instead of 6 (see Run cap)
```

The loop ends itself when the backlog is empty or everything left is blocked. It also ends when the proposals tracker needs a human: the picker errors (it can't read the tracker, or the tracker's format has drifted), or still returns `preflight` after the run filed the approved proposals.

Watch progress on the GitHub issues and PRs. Each issue gets the `factory:in-progress` label while it's being worked on, and its PR lists every acceptance criterion with its test and the code path confirmed to fail it.

## Labels

- `factory`: part of the backlog.
- `factory:in-progress`: claimed by a run. If a run dies, the next run resumes it. A lanes run's picker also posts a claim comment when it adds the label (see [Lanes](#lanes)).
- `factory:blocked`: needs a human. The issue comment says what's needed. Fix it, then remove the label.
- `factory:triage`: an out-of-scope finding a run filed, or a `Decision:` issue for a default a run shipped. Review it, then either remove `factory:triage` (optionally adding a priority) to queue it, or close it. Each run's report includes a triage digest once 5 or more are waiting.
- `factory:needs-human-merge`: the PR changes the factory itself. CI and review have passed; a human reviews and merges it. The picker skips the issue until the merge closes it.
- `factory:proposals`: only the pinned proposals tracker. It isn't a task.
- `area:factory`: the task changes the factory itself (filed from a `process` proposal).
- `area:infra`: the task changes CI, `package.json` or the e2e harness. Like `area:factory`, it makes a lanes run take the issue alone (see [Lanes](#lanes)).
- `factory:p1` / `factory:p2` / `factory:p3`: priority. `p1` runs before everything else that's ready, and `p3` runs last. Unlabelled counts as `p2`.
  - **Label the feature; its prerequisites follow.** An open issue runs at its *effective* priority: the highest of its own and that of every open issue depending on it through `**Depends on:**` lines, directly or transitively. So a `p1` issue's unlabelled or `p3` prerequisites run as `p1`, and its own label never lowers an issue. Issues awaiting triage pass nothing down (nor through them); blocked issues do, since their prerequisites are what unblocks them. When an issue inherits its priority, the picker's output names the dependent in `inherited_from`.
  - **Ties:** within a `p1` or `p3` priority, the issue whose label was applied first runs first. An inherited priority counts from when the dependent got its label. Issues without a label time, and every `p2` tie (explicit `p2` equals unlabelled), go by lowest issue number. The picker reads label times from the issue events API, only for the issues tied at the top.

## Steering

- **Change upcoming work:** edit the GitHub issue (acceptance criteria are the contract).
- **Add work:** create an issue with label `factory`, a `**Depends on:** #a, #b` (or `none`) first line, and acceptance criteria.
- **Reorder work:** use the priority labels. Use `**Depends on:**` only for real dependencies, never just to delay a task.
- **Change a decision:** edit or add an ADR in `docs/architecture.md` on `main`. Every run reads it.
- **Pause:** stop the loop (Esc / Ctrl-C), or add `factory:blocked` to the next issue.
- **Re-seed from the backlog file:** `node factory/sync-issues.mjs`. It's idempotent and only creates tasks that are missing.

## Reflection

A run that hit friction ends with a short reflection. Friction means more than one review round, a QA failure, a gate sent back, a CI retry, a discarded verifier report or relaunched builder, a blocked run, or a production incident. Clean runs skip it.

The coordinator proposes up to 3 improvements, using only what the run already produced: the subagents' reports and its own log of what went wrong. Each proposal is one of two kinds:
- **process:** changes the factory itself, such as the skill, agent definitions, picker, CI or how issues are written.
- **code-health:** removes a recurring cost, such as the same review finding showing up across tasks or repeated local setup.

A lanes run reflects as each lane closes, on that lane's friction, and once more at its end for what no lane covered (see [Run cap and per-lane reflection](#run-cap-and-per-lane-reflection)).

Each proposal has evidence from the run, a severity (S1 could ship something wrong or break the factory, S2 wastes rounds or tokens, S3 is polish), a value, an effort and a suggested priority. Proposals go to the pinned `factory:proposals` issue. A problem that comes up again bumps the existing row's `seen` count instead of adding a new row, and an S2 seen 3 or more times is suggested as p1.

**Your part:** tick a proposal to approve it. Add `→ p1` (or `p2`, `p3`) to override its priority. Strike the title through (`~~title~~`) to reject it, and it won't be proposed again. The very next run files approved proposals as `factory` issues with that priority: the picker returns `preflight` instead of a task until they're filed.

**Who merges:** code-health tasks run and merge like any other task. A task whose branch touches `.claude/`, `factory/`, `.github/`, `CLAUDE.md` or `docs/factory.md` gets its PR opened, reviewed and run through CI. Then it's labelled `factory:needs-human-merge` and left for you to merge. The factory never changes its own rules or gates without a human seeing it.

## Safety and verification

- Agents never run `pnpm dev` (it loads `apps/api/.env.local`, which points at hosted Neon and Upstash), never read `.env*` files, and never deploy. The agent definitions spell out how to run the app against local services only.
- After each merge, the coordinator waits for the production deploy and smoke-tests it with read-only requests. A broken production stops the loop with a `factory:blocked` issue.
- Agents run local e2e side by side, each from its own worktree, so each run gets its own ports and build folder: `E2E_WEB_PORT`, `E2E_API_PORT` and `E2E_OUT_DIR` (defaults 4173, 8788 and `apps/web/dist`, which CI uses). The convention is a block of ten ports per issue, starting at `20000 + 10 × (<issue#> mod 1200)`, which stays in 20000–31999 (below the OS ephemeral ranges) for any issue number: the builder takes the first two, QA the next two, and each builds into its own `/tmp/nook-e2e-<role>-<issue#>`. The build empties that folder, so only `apps/web/dist`, `apps/web/dist-<name>` or `nook-e2e-<name>` directly in `/tmp` is accepted. The build and preview pass Vite's `--bypass-lock`, since Vite 8 allows only one preview per checkout. For repeated realtime runs, `E2E_WS_SOCKETS_PER_IP` and `E2E_WS_CONNECTIONS_PER_MINUTE` raise the local API's per-IP gateway limits; only the local server reads them, and it refuses them on Vercel.
- A local run only tests servers it started (#167). `scripts/e2e-serve.mjs` starts each one: it refuses a port that already answers on `127.0.0.1` or `::1`. Then, after every poll of the server's URL and after an early exit (its server crashing on bind, say), it checks that every process listening on the port (per `lsof`) is its own, and only reports the server ready once that holds and the URL answers. Otherwise it stops with an error naming the port, PID and command, and stops what it started. `E2E_REUSE=1` brings back Playwright's reuse of a running server, for a developer's own servers only. CI keeps Playwright's own start with no reuse.
- Only one perf spec runs at a time on the machine (#163). Each `*.perf.spec.ts` calls `usePerfLock()` (`apps/web/e2e/perfLock.ts`): its test worker takes `/tmp/nook-e2e-perf.lock` (by PID and start time) before the first test, waiting up to 20 minutes while another run holds it, and gives it back after the last, however the run selects its projects. A lock whose worker has died, or whose PID the OS reused, is taken over (`scripts/process-lock.mjs`).
- One coordinator session per checkout (#163). Step 0 of every `/next-task` run, with lanes or without, takes `factory-run.lock` in the repository's git dir for its Claude Code session (`node scripts/run-lock.mjs take --session $PPID`) and gives it back when the run stops. A second session is refused, since it would resume the first one's in-progress issues while they're still being worked on. A lock left by a session that has exited is taken over; one held by a session that is still open but no longer running the factory is released by a human (never by a coordinator): `node scripts/run-lock.mjs release --force`. The lock assumes `$PPID` of a Bash tool call is the long-lived session process: under a wrapper that runs each command in its own short-lived process, the holder would exit at once and the lock would protect nothing, and a host that runs several sessions in one process would see them as one session.
- The canvas perf test throttles the CPU locally to approximate CI's slower software rendering. On CI, a perf-only failure is re-run once before anyone chases it, because runner speed varies.

### Who runs the e2e suite
The full suite takes 10–12 minutes on a machine other lanes share, and most load-related flakes came from running it again in QA (#279), so only two places run it in full: the builder, once before its first report, and CI, on a clean machine, before every merge.

| Who | When | What |
|---|---|---|
| Builder | Before its first report | The full `pnpm test:e2e`, and reports it as `full`. The coordinator sends a first report back without one |
| Builder | Fix rounds (QA, review or CI findings, merge conflicts) | Only the affected specs: the ones the fix adds or changes (or that import an e2e helper it changes), the ones covering the areas it touches, and any a finding names, staged as QA's below; reported as `affected: <specs>` |
| QA | Every round, `SCOPE: full` or `delta` | Only the affected specs, chosen from the diff (spec files it adds or changes and specs importing a changed e2e helper, specs covering the touched areas, the specs the builder's criteria name, their WebKit twins, perf specs only for per-frame changes, and a sample spec for the first two runs below for a harness change), plus `--repeat-each` where timing or flakiness is in scope. Every run passes `--no-deps` (else a spec of a dependent project pulls in nearly the full suite), so QA keeps the project order itself in separate runs: Chromium and WebKit specs, then acceptance and gateway specs with `--workers=1` (one test at a time, inside the gateway's per-IP limits), then perf specs alone. Its report lists them in `E2E_SPECS` with why. `SCOPE: full` means every criterion, checked in the browser, not the full suite |
| CI | Every push to the PR | The full suite on the branch merged with `main`, on a clean runner. It's the gate: nothing merges until it passes |

### What main's CI verifies
Every PR run tests the PR merged into `main` (`refs/pull/<n>/merge`) and, once every check has passed, records the tree it tested (`git rev-parse HEAD^{tree}`) as its `tested-tree` artifact. A squash merge onto a `main` that hasn't moved since has that same tree, which the coordinator makes sure of before every merge. So the push run on `main` (#297) first runs `scripts/ci-same-tree.mjs` (tests: `scripts/ci-same-tree.test.ts`, `scripts/ci-workflow.test.ts`): it finds the one PR merged as that commit, that PR's latest successful `pull_request` CI run on its final head, and that run's record.

- **Same tree:** `check-and-e2e` skips `pnpm check`, `./factory/next.test.sh` and the e2e suite, and passes. Its summary links the PR run that covered the tree. Setup and installs still run, so `main` keeps saving the pnpm and Playwright caches every PR run restores.
- **Anything else:** the full job, exactly as on a PR. That covers a direct push, a merge after `main` moved, no successful run, a missing, expired (30 days) or malformed record, and any API error, rate limit, timeout or unparsable answer, as well as the check itself failing or running over its 3 minutes.

So a green `main` means its exact tree passed the full CI once, on the PR or on `main`. What `main` no longer gets after a same-tree merge is a second run of the same tree: a load-sensitive flake (#205) can't turn `main` red for code that already passed, and a change outside the tree (a new runner image, or a registry or service outage) shows up on the next PR instead.

## Lanes

`/next-task --lanes N` works on up to N tasks at once (#163). Start with 2. Without the flag, the factory runs one task at a time, exactly as before. Either way, only one coordinator session runs per checkout (the run lock, above): lanes run inside that one session.

- **Picking.** `./factory/next.sh --lanes N` first resumes every `factory:in-progress` issue (up to N), then fills the free lanes with ready issues in the usual priority order, skipping any that **overlap** an issue already held or picked. Two issues overlap when either has no `area:*` label or has `area:factory` or `area:infra`, when they share an `area:*` label, or when their numbers are equal mod 1200 (the same e2e port block). So unlabelled, `area:factory` and `area:infra` issues always run alone (#191): an `area:factory` issue changes the files the lanes run on, and an `area:infra` one changes CI, `package.json` or the e2e harness every lane uses. Another area label on the same issue doesn't change that. **Add `area:*` labels to issues that can run side by side.** The answer lists the lanes, the ready issues skipped for `overlapping`, and any `lost` to another picker.
- **Claiming.** The picker claims each ready pick itself: it adds `factory:in-progress`, then posts a comment starting `<!-- factory-claim:<token> -->`. This guards only the moment of claiming, against a picker the run lock can't see (a session on another machine, or `next.sh` run by hand): the earliest claim comment not yet released wins, and the other picker releases its own (`<!-- factory-release:<token> -->`) and leaves the issue. Each claim is read twice, 3 s apart (`FACTORY_CLAIM_SETTLE`), and stands only if both reads agree, in case a read lags behind GitHub. A picker also gives up any pick that overlaps an issue another picker claimed at the same moment; then both may give up, and the next run picks again. Claims more than 2 minutes older than the newest on an issue are ignored. Claims don't stop a later picker from resuming a claimed issue: only the run lock does. Refills widen that gap (a refill resumes in-progress issues its run doesn't hold, including one another picker won from it earlier), so a refill never resumes an issue its run logged as `lost`.
- **Working.** Each lane has its own worktree at `.claude/lanes/<n>`, its own builder and verifiers, and a status file `.claude/lanes/<n>.json`. The main checkout stays on `main`. Ports, build folders and service containers already follow the issue number, so lanes don't collide, and the perf lock keeps frame-rate tests from running at the same time.
- **Shipping.** One lane at a time: it merges `origin/main` into its branch (a merge, so an already pushed branch needs no force push; a conflict goes back to its builder and through one more review round), then PR, CI, merge and the production check, before the next lane starts shipping. Factory-file PRs still wait for a human. A lane that blocks stops alone; a broken production stops all shipping and parks the other lanes for the next run.
- **Refilling.** When a lane closes (merged, awaiting a human merge, or blocked) while others are still open, the coordinator picks for the free lanes at once (#192): `./factory/next.sh --lanes N --holding <a,b,…>`, naming the issues the open lanes still hold in progress. Held issues take up their lanes and hold their areas, so the picker never hands one back as `resume` and never starts an issue overlapping one; it refuses a held issue that is no longer open and in progress. A refill files approved proposals first (step 0, without retaking the run lock), since the picker answers `preflight` until they're filed. A refill also keeps a **priority barrier** (#276): after resuming any in-progress issues it doesn't hold, it fills one effective priority at a time and stops at the first priority where a ready issue can't start beside the open lanes (an overlap, or an issue that runs alone while any lane is open) with a lane still free. Issues at that priority that fit still start; nothing of a lower priority does, so a higher-priority issue is never starved by a stream of lower-priority refills. The answer's `waiting` field lists the issues that left lanes idle (`[{"number": 271, "priority": "p2", "reason": "runs alone"}]`; other reasons are `#<n> runs alone`, `shares area:<x> with #<n>` and `shares an e2e port block with #<n>`). An entry whose reason names a pick that was then `lost` is dropped, since that issue never started; so `waiting` is `[]` when no lane was left idle by the barrier, or when every waiting entry named a lost pick. A run-alone issue waits until no open lane holds an issue: then a refill without `--holding` (only a lane checking production is open) or the next run's first pick, neither of which has a barrier, starts it. A lane the picker has nothing for stays closed until another lane closes, and the run ends when every lane has closed. Refills stop once the run reaches its cap (below).
- **Log.** Every lane event goes to `.claude/lanes/lanes.log`, one line each: `<UTC time> #<n> <event> <detail>`. A run starts with `run lanes=<N> cap=<k> triage=<count> …` (no issue number). Each refill logs a `refill` line (held, picked, overlapping, waiting, lost, skipped-lost) on the closed lane's issue, or `refill none: run cap reached (<which>)` once the cap stops refills, and `held-refused` on a lane whose held issue the picker refused (closed or relabelled mid-run; not checkout damage). A lane close that updated the tracker logs `reflect` with its rows, and one that posted the triage digest logs `digest triage=<count>`.

### Run cap and per-lane reflection
With continuous refills, a run could otherwise last as long as the backlog does, and its report, triage digest and reflection would wait that long (#277: the 2026-12-19 run shipped 8 issues over about 8 hours before writing any of them).
- **Run cap.** A run stops refilling once it has closed `RUN_LANE_CAP` lanes (merged, awaiting-human and blocked all count) or `RUN_WALL_CAP_MIN` minutes have passed since its `run` line, whichever comes first. The open lanes finish, then the run reports, posts the digest and reflects as usual, and under `/loop` the next run starts fresh. After each lane close the coordinator runs `node factory/lane-close.mjs --log .claude/lanes/lanes.log --triage <count>`, which counts the distinct issues with a `closed` line since the last `run lanes=` line and prints whether to refill (a log it can't trust, such as a bad time on that line, makes it exit 2 rather than fall back to an earlier run, and the coordinator stops refilling) (`"refill": false` with `"cap_reached": "6 closed lanes"` or `"4 h wall time"` once a cap is reached). `/next-task --lanes N --cap <k>` overrides the lane cap for one run; the coordinator writes it on the `run` line as `cap=<k>`, where the helper reads it.
- **Per-lane reflection.** When a lane closes with friction (a blocked lane always has some), the coordinator runs the reflection's tracker update for that lane straight away, first in closing it (before its `closed` line, so a crash meanwhile leaves its status file and no `closed` line, not a closed lane with no reflection) and so before the refill: at most 3 rows added or bumped, with the usual scoring, dedupe and Rejected rules, written to the tracker in that step, so each update shows in its edit history while the run goes on. It never ticks a box. The end-of-run reflection then lists those rows and only adds what no lane covered: patterns across lanes, refill failures, parked lanes and production incidents.
- **Digest refresh.** If the open `factory:triage` count has grown by `DIGEST_GROWTH` or more since the run's last digest (or since the `triage=` count on its `run` line), the coordinator posts the digest at that lane close too, and logs `digest triage=<count>` as the new baseline.

**Knobs.** The defaults are reversible: constants at the top of `factory/lane-close.mjs`, which the helper applies. Changing one is a small PR (the constant, its test, and the figures quoted here and in the skill's Lanes section and L5), with no data migration and nothing stored to rewrite:

| Knob | Default | Per-run override |
|---|---|---|
| `RUN_LANE_CAP` | 6 closed lanes | `--cap <k>`, 1 to 99 |
| `RUN_WALL_CAP_MIN` | 240 minutes (4 h) from the `run` line | none |
| `DIGEST_GROWTH` | 10 more open `factory:triage` issues | none |

### Evaluating the two-lane trial
Lanes only fill once ready issues carry `area:*` labels: unlabelled, `area:factory` and `area:infra` issues run alone (decision #191). The backlog was labelled on 2026-12-18; keep labelling new issues, or the trial mostly runs one lane. Then run two lanes for at least a day, and compare with the single-lane runs before it (#163's acceptance criteria):
- **No port clashes, no checkout damage:** `grep -E ' (port-clash|checkout) ' .claude/lanes/lanes.log` prints nothing, and `node scripts/run-lock.mjs status` never showed a second session. Also check that no builder or QA report mentioned `e2e: the … port … is already in use`, and that step 0 never found unknown dirt in the main checkout.
- **Merges and production checks one at a time:** in `lanes.log`, each `merged` line is followed by its own `prod` line before the next lane's `merged` line. On GitHub, each merge commit on `main` got its `success` Vercel status before the next factory merge.
- **Flake rate no worse than one lane:** count CI attempts that failed and then passed on a rerun with no new commit (`ci … rerun` then `pass`), per merged PR, for the trial and for the same number of single-lane PRs before it (`gh run list --workflow CI --branch <branch>` for each). Do the same for local e2e failures the builders reported as flaky. The trial passes if its rate is no higher.
- **Throughput:** factory issues closed per day in the trial vs before (`gh issue list --label factory --state closed --search "closed:<from>..<to>"`), and the share of lanes left unfilled for `overlapping` (from the `run` and `refill` lines). Many overlaps mean the backlog needs `area:*` labels before a third lane would help.
- **Lane utilisation:** from `lanes.log`, each lane is busy from its `start` line to its `closed` line. Utilisation is the summed busy time over N × the run's wall time (from the `run` line to the last `closed`). A `merged` lane checking production doesn't count toward N for a refill, so utilisation can go slightly above 1. A gap between a `closed` line and the next `start` is a lane left idle: a `refill … picked none` line says the picker had nothing that didn't overlap the open lanes (its `overlapping` says what overlapped), or held lanes idle for a higher-priority issue (its `waiting` says which, and why; with `waiting` empty, a `lost` pick at the barrier's priority explains the idle lane), a `skipped-lost` entry says the lane was left free rather than resume an issue the run had lost, `refill failed` says the refill itself failed, and `refill none: run cap reached` says the run had reached its cap (its lanes then drain, and utilisation falls at the end of a capped run by design). Compare it with the share of `refill` lines that picked something.

Go to three lanes only if all three criteria hold and the overlap share is low.

### Permissions for lanes (owner action)
The project's `.claude/settings.json` allow-list doesn't cover the commands a lanes run uses, so each one prompts (and stalls an unattended loop) until it's allowed. To run lanes unattended, the owner adds these, or approves them when asked:
- `Bash(./factory/next.sh --lanes:*)`
- `Bash(git worktree add .claude/lanes/:*)`, `Bash(git worktree remove .claude/lanes/:*)`, `Bash(git worktree list:*)`
- `Bash(git -C .claude/lanes/:*)` (or the absolute path of `.claude/lanes/`), for `fetch`, `merge`, `merge --abort`, `rev-parse`, `branch --show-current`, `diff` and `push` in a lane's worktree
- `Bash(git push origin --delete t/*)`, which replaces `gh pr merge --delete-branch` for a merged lane
- `node scripts/run-lock.mjs` (every run, lanes or not) and `node factory/lane-close.mjs` (each lane close) are already covered by `Bash(node:*)`, and the tracker and triage reads and writes (`gh issue list`, `gh issue edit`) by `Bash(gh issue:*)`.

## Human checkpoints

Even with an autonomous loop, these need you, and the factory will label the issue `factory:blocked` and stop on them:
- Account or billing actions (Vercel, Neon, Upstash, GitHub settings).
- The T04 spike outcome, if it recommends moving the gateway off Vercel.
- Any change to an accepted ADR that the factory proposes but can't justify within the task.
- Approving proposals in the pinned tracker, and merging PRs labelled `factory:needs-human-merge`. These don't stop the loop.
