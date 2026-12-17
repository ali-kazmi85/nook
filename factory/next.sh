#!/usr/bin/env bash
# Picks the next factory task deterministically.
# Prints one JSON line: {"status":"resume|ready|empty|blocked","number":N,"title":"...","criteria":true|false}
#   criteria (resume/ready only) - a hint: the body has a line starting with "Acceptance criteria"
#             (optionally as a #-heading or in bold) directly followed by a list item. The builder
#             makes the final call, since a section in an unusual format can read as false.
#   resume  - an issue is already labeled factory:in-progress (a previous run didn't finish)
#   ready   - highest-priority open factory issue (factory:p1 > p2 > p3; unlabeled = p2),
#             lowest number first within a priority, not blocked, awaiting triage or
#             awaiting a human merge, whose "Depends on:" issues are all closed
#   empty   - no open factory issues remain: the backlog is done
#   blocked - open issues remain, but every one is blocked, awaiting triage (factory:triage)
#             or waiting on dependencies
set -euo pipefail

open_json=$(gh issue list --label factory --state open --limit 300 --json number,title,labels,body)
closed=$(gh issue list --label factory --state closed --limit 300 --json number --jq '[.[].number]')

jq -c --argjson closed "$closed" '
  def labels: [.labels[].name];
  def prio: (labels | if index("factory:p1") then 1 elif index("factory:p3") then 3 else 2 end);
  def criteria: (.body // "") | test("(?m)^(#{1,6}[ \\t]*|\\*\\*)?acceptance criteria\\b[^\\n]*\\n\\s*([-*+]|[0-9]+[.)])[ \\t]+\\S"; "i");
  def deps: ((.body | capture("(?m)^\\*\\*Depends on:\\*\\*(?<d>.*)$").d // "") | [scan("#([0-9]+)")[] | tonumber]);
  (sort_by(.number)) as $open
  | ($open | map(select(labels | index("factory:in-progress"))) | first) as $wip
  | if $wip then {status:"resume", number:$wip.number, title:$wip.title, criteria:($wip | criteria)}
    elif ($open | length) == 0 then {status:"empty"}
    else
      ($open
        | map(select(labels | (index("factory:blocked") or index("factory:triage") or index("factory:needs-human-merge")) | not))
        | map(select(deps | all(. as $d | $closed | index($d))))
        | sort_by(prio, .number)
        | first) as $next
      | if $next then {status:"ready", number:$next.number, title:$next.title, criteria:($next | criteria)}
        else {status:"blocked", open: ($open | map(.number))} end
    end
' <<<"$open_json"
