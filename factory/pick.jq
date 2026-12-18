# What factory/next.sh and factory/lanes.sh both read from an issue list (`gh issue list
# --json number,title,labels,body`). Loaded with `jq -L factory 'include "pick"; …'`.

def labels: [.labels[].name];
def prio: (labels | if index("factory:p1") then 1 elif index("factory:p3") then 3 else 2 end);
def criteria: (.body // "") | test("(?m)^(#{1,6}[ \\t]*|\\*\\*)?acceptance criteria\\b[^\\n]*\\n\\s*([-*+]|[0-9]+[.)])[ \\t]+\\S"; "i");
def deps: ((.body | capture("(?m)^\\*\\*Depends on:\\*\\*(?<d>.*)$").d // "") | [scan("#([0-9]+)")[] | tonumber]);
def in_progress: labels | index("factory:in-progress") != null;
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

# The open issues (input, sorted by number) that could start now: not blocked, awaiting
# triage or awaiting a human merge, with every "Depends on:" issue in $closed. Each has its
# own priority, its effective priority ("eff": the highest of its own and that of every
# open issue depending on it, directly or transitively; triage issues pass nothing down,
# blocked ones do), the issues whose label sets that priority ("sources") and its labels.
def ready($closed):
  . as $open
  | ($open | map(select(labels | index("factory:triage") | not))) as $nodes
  | ($nodes | map({key: (.number | tostring), value: prio}) | from_entries) as $prio
  | (reduce $nodes[] as $i ({}; reduce ($i | deps[]) as $d (.; .[$d | tostring] += [$i.number]))) as $dependents
  | $open
  | map(select(labels | (index("factory:blocked") or index("factory:triage") or index("factory:needs-human-merge")) | not))
  | map(select(deps | all(. as $d | $closed | index($d))))
  | map(closure($dependents; .number) as $reach
      | ($reach | map($prio[tostring]) | min) as $eff
      | {number, title, criteria: criteria, own: prio, eff: $eff, labels: labels,
         sources: ($reach | map(select($prio[tostring] == $eff)) | sort)});

# Orders ready issues (from `ready`) best first: effective priority, then the earliest label
# time ($times: number -> time) among each issue's sources (issues without one after those
# with one), then the lowest number. Each gets the source it ranks by ("src").
def rank($times):
  def time($n): $times[$n | tostring];
  map(. as $c | ($c.sources | sort_by([time(.) == null, time(.) // "", .]) | first) as $src
      | $c + {src: $src, key: [$c.eff, time($src) == null, time($src) // "", $c.number]})
  | sort_by(.key);

# A picked issue as next.sh reports it.
def picked: {status: "ready", number, title, criteria} + (if .own > .eff then {inherited_from: .src} else {} end);
