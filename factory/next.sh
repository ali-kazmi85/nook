#!/usr/bin/env bash
# Picks the next factory task deterministically.
# Prints one JSON line: {"status":"resume|ready|empty|blocked","number":N,"title":"...","criteria":true|false}
# or {"status":"preflight","rows":["R<id>",…]}.
#   preflight - a row under "## Pending" in the open factory:proposals tracker is ticked (approved)
#             or struck through (rejected); see the row forms below. The coordinator must run the
#             skill's step 0 (which files or rejects them) and then run next.sh again. This comes before
#             resume: filing is quick and happens on main, so a resumed task starts clean and an
#             approval is always filed by the very next run.
#   criteria (resume/ready only) - a hint: the body has a line starting with "Acceptance criteria"
#             (optionally as a #-heading or in bold) directly followed by a list item. The builder
#             makes the final call, since a section in an unusual format can read as false.
#   inherited_from (ready only, optional) - the dependent whose priority label raised this
#             issue's effective priority above its own.
#   resume  - an issue is already labeled factory:in-progress (a previous run didn't finish)
#   ready   - the open factory issue with the highest effective priority that is not blocked,
#             awaiting triage or awaiting a human merge, and whose "Depends on:" issues are all
#             closed. Effective priority is the highest of the issue's own (factory:p1 > p2 > p3;
#             unlabeled = p2) and that of every open issue depending on it, directly or
#             transitively. Triage issues pass nothing down; blocked ones do. Ties go to the
#             issue whose p1/p3 label (or the label of the dependent it inherits from) was
#             applied first, then to the lowest number.
#   empty   - no open factory issues remain: the backlog is done
#   blocked - open issues remain, but every one is blocked, awaiting triage (factory:triage)
#             or waiting on dependencies
set -euo pipefail

# Preflight: never pick a task while the proposals tracker has rows awaiting filing (#173).
# No open tracker issue means nothing to file, so picking carries on. A tracker that can't be
# read stops the picker: skipping the check would silently leave approvals unfiled.
fail_tracker() {
  echo "next.sh: couldn't read the factory:proposals tracker ($1); not picking a task without the preflight check" >&2
  exit 1
}
tracker=$(gh issue list --label factory:proposals --state open --limit 10 --json number,body) || fail_tracker "gh failed"
jq -e 'type == "array"' <<<"$tracker" >/dev/null 2>&1 || fail_tracker "not a JSON list of issues"
# Rows needing action, exactly as step 0 of the /next-task skill defines them: top-level `-`, `*`
# or `+` items under the "## Pending" heading (up to the next #/## heading; code fences skipped)
# that are ticked ("[x] **R<id>**", "[X]" too), or unticked with the whole row struck
# ("[ ] ~~**R<id>** …") or the title struck ("… · ~~title~~", optionally then "→ p<n>"). A row
# both ticked and struck is ticked: step 0 files it.
# The header's "~~title~~" instruction, ~~ inside a title or another field, and sub-bullets
# don't count. An open tracker without a Pending heading, or with a code fence left open (which
# would hide every later row), has drifted from that format: fail.
scan=$(jq -c '
  def row: "^[-*+] \\[(?:[xX]\\] (?:~~)?| \\] ~~| \\] (?=\\*\\*R[0-9]+\\*\\*.*~~[^~]+~~(?:[ \t]*→[ \t]*p[1-3])?[ \t]*$))\\*\\*R[0-9]+\\*\\*";
  # A fence opens on a run of 3+ backticks or tildes (a backtick run followed by another
  # backtick on the same line is inline code) and closes only on a line holding just a run of
  # the same character at least as long.
  def fence_run: capture("^[ \t]*(?<run>`{3,}|~{3,})(?<rest>.*)$");
  map(. as $issue | (.body // "") | gsub("\r"; "") | split("\n")
      | reduce .[] as $l ({in: false, fence: null, seen: false, rows: []};
          ([$l | fence_run] | first) as $f
          | if .fence then
              (if $f and ($f.run[0:1] == .fence[0:1]) and ($f.run | length) >= (.fence | length)
                  and ($f.rest | test("^[ \t]*$")) then .fence = null else . end)
            elif $f and (($f.run[0:1] == "~") or ($f.rest | test("`") | not)) then .fence = $f.run
            elif ($l | test("^#{1,2}[ \t]")) then .in = ($l | test("^##[ \t]+Pending\\b"; "i")) | .seen = (.seen or .in)
            elif .in and ($l | test(row)) then .rows += [$l | capture("\\*\\*(?<id>R[0-9]+)\\*\\*").id]
            else . end)
      | . + {number: $issue.number})
  | {rows: map(.rows[]),
     problem: ((map(select(.fence) | "unclosed code fence in issue #\(.number)")
              + map(select(.seen | not) | "no \"## Pending\" heading in issue #\(.number)")) | first)}
' <<<"$tracker")
problem=$(jq -r '.problem // empty' <<<"$scan")
if [[ -n "$problem" ]]; then fail_tracker "$problem"; fi
rows=$(jq -c '.rows' <<<"$scan")
if [[ "$rows" != "[]" ]]; then
  jq -cn --argjson rows "$rows" '{status: "preflight", rows: $rows}'
  exit 0
fi

open_json=$(gh issue list --label factory --state open --limit 300 --json number,title,labels,body)
closed=$(gh issue list --label factory --state closed --limit 300 --json number --jq '[.[].number]')

# Pass 1: either the final answer ({"result":…}) or the ready issues tied at the top
# effective priority, each with the issues whose label sets that priority ("sources").
pick=$(jq -c --argjson closed "$closed" '
  def labels: [.labels[].name];
  def prio: (labels | if index("factory:p1") then 1 elif index("factory:p3") then 3 else 2 end);
  def criteria: (.body // "") | test("(?m)^(#{1,6}[ \\t]*|\\*\\*)?acceptance criteria\\b[^\\n]*\\n\\s*([-*+]|[0-9]+[.)])[ \\t]+\\S"; "i");
  def deps: ((.body | capture("(?m)^\\*\\*Depends on:\\*\\*(?<d>.*)$").d // "") | [scan("#([0-9]+)")[] | tonumber]);
  # Every node reachable from $start along $g (number -> dependents), including $start.
  # The seen list stops cycles.
  def closure($g; $start):
    {seen: [$start], queue: [$start]}
    | until(.queue | length == 0;
        .queue[0] as $h
        | .queue |= .[1:]
        | reduce ($g[$h | tostring] // [])[] as $n (.;
            if .seen | index($n) then . else .seen += [$n] | .queue += [$n] end))
    | .seen;
  (sort_by(.number)) as $open
  | ($open | map(select(labels | index("factory:in-progress"))) | first) as $wip
  | if $wip then {result: {status:"resume", number:$wip.number, title:$wip.title, criteria:($wip | criteria)}}
    elif ($open | length) == 0 then {result: {status:"empty"}}
    else
      ($open | map(select(labels | index("factory:triage") | not))) as $nodes
      | ($nodes | map({key: (.number | tostring), value: prio}) | from_entries) as $prio
      | (reduce $nodes[] as $i ({}; reduce ($i | deps[]) as $d (.; .[$d | tostring] += [$i.number]))) as $dependents
      | ($open
          | map(select(labels | (index("factory:blocked") or index("factory:triage") or index("factory:needs-human-merge")) | not))
          | map(select(deps | all(. as $d | $closed | index($d))))
          | map(closure($dependents; .number) as $reach
              | ($reach | map($prio[tostring]) | min) as $eff
              | {number, title, criteria: criteria, own: prio, eff: $eff,
                 sources: ($reach | map(select($prio[tostring] == $eff)) | sort)})) as $ready
      | if ($ready | length) == 0 then {result: {status:"blocked", open: ($open | map(.number))}}
        else ($ready | map(.eff) | min) as $top
          | {label: "factory:p\($top)", candidates: ($ready | map(select(.eff == $top)))}
        end
    end
' <<<"$open_json")

if jq -e 'has("result")' <<<"$pick" >/dev/null; then
  jq -c '.result' <<<"$pick"
  exit 0
fi

# Label times only matter for a tie under an explicit label (p2 equals unlabelled, so it has none).
label=$(jq -r '.label' <<<"$pick")
times='{}'
if [[ "$label" != "factory:p2" ]] && jq -e '.candidates | length > 1' <<<"$pick" >/dev/null; then
  for n in $(jq -r '[.candidates[].sources[]] | unique | .[]' <<<"$pick"); do
    if events=$(gh api "repos/{owner}/{repo}/issues/$n/events?per_page=100" --paginate) &&
      t=$(jq -rs --arg l "$label" \
        'add // [] | map(select(.event == "labeled" and .label.name == $l)) | last | .created_at // empty' <<<"$events"); then
      if [[ -n "$t" ]]; then times=$(jq -c --arg n "$n" --arg t "$t" '.[$n] = $t' <<<"$times"); fi
    else
      echo "next.sh: couldn't read label events for #$n; treating it as having no label time" >&2
    fi
  done
fi

# Pass 2: oldest label time first (issues without one after those with one), then lowest number.
jq -c --argjson times "$times" '
  def time($n): $times[$n | tostring];
  .candidates
  | map(. as $c | ($c.sources | sort_by([time(.) == null, time(.) // "", .]) | first) as $src
      | $c + {src: $src, key: [time($src) == null, time($src) // "", $c.number]})
  | sort_by(.key)
  | first
  | {status:"ready", number, title, criteria} + (if .own > .eff then {inherited_from: .src} else {} end)
' <<<"$pick"
