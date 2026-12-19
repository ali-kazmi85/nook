# The lane picker's rules (factory/lanes.sh), on top of pick.jq. Loaded with
# `jq -L factory 'include "lanes"; …'`, which includes pick.jq.

include "pick";

# Two issues overlap, so they never run at once, when:
#  - either has no area:* label, or has area:factory (it edits the files the lanes run
#    on) or area:infra (CI, package.json, the e2e harness): such an issue runs alone;
#  - they share an area:* label;
#  - their numbers are equal mod 1200, so they would share an e2e port block (#80).
# $a and $b are {number, labels}.
def areas: map(select(startswith("area:")));
def alone: (areas | length == 0) or any(.[]; . == "area:factory" or . == "area:infra");
def overlaps($a; $b):
  ($a.number % 1200 == $b.number % 1200)
  or ($a.labels | alone) or ($b.labels | alone)
  or any($a.labels | areas | .[]; . as $x | $b.labels | index($x) != null);

# The first lanes, from the open issues: every factory:in-progress issue resumes (lowest
# number first, at most $want of them), and every in-progress one, resumed or not, holds
# its areas. Or the final answer when nothing could start: empty or blocked, as next.sh.
# $held (a refill, #192): the issues this run's live lanes hold. Each takes up one of the
# $want lanes and never resumes; each must be open and in progress, or the answer is an
# error, since a held issue the picker can't see could be handed out again. A refill also
# raises the priority barrier (#276, see take).
def start($closed; $want; $held):
  sort_by(.number) as $open
  | ($open | map(select(in_progress))) as $wip
  | ($open | ready($closed) | map(select(.labels | index("factory:in-progress") | not))) as $ready
  | ([$held[] | select(. as $h | $wip | map(.number) | index($h) | not)] | first) as $stray
  | if $stray then
      {error: "held issue #\($stray) \(if $open | map(.number) | index($stray) then "isn't labelled factory:in-progress" else "isn't open (closed, or not a factory issue)" end)"}
    elif ($open | length) == 0 then {result: {status: "empty"}}
    elif ($wip | length) == 0 and ($ready | length) == 0 then {result: {status: "blocked", open: ($open | map(.number))}}
    else {want: ($want - ($held | length)),
          wip: ($wip | map(.number)),
          lanes: (($wip | map(select(.number as $n | $held | index($n) | not)))[:$want - ($held | length)]
                  | map({status: "resume", number, title, criteria: criteria})),
          taken: ($wip | map({number, labels: labels})),
          ready: $ready,
          overlapping: [],
          barrier: ($held | length > 0),
          waiting: []}
    end;

# Why ready issue $c can't start beside the issues in $taken (it overlaps one of them).
def overlap_reason($c; $taken):
  if $c.labels | alone then "runs alone"
  else first($taken[] | select(overlaps(.; $c))) as $t
    | if $t.labels | alone then "#\($t.number) runs alone"
      elif $t.number % 1200 == $c.number % 1200 then "shares an e2e port block with #\($t.number)"
      else "shares \(first($c.labels | areas | .[] | select(. as $x | $t.labels | index($x) != null))) with #\($t.number)"
      end
  end;

# Fills free lanes from the ready issues at effective priority $eff, best first (rank),
# skipping those that overlap an issue already held or picked. With the barrier up (a
# refill, #276), issues skipped here while a lane is still free afterwards go to "waiting":
# nothing of a lower priority starts while they wait, so the caller stops filling.
def take($eff; $times):
  reduce (.ready | map(select(.eff == $eff)) | rank($times))[] as $c (. + {skipped: []};
    if (.lanes | length) >= .want then .
    elif any(.taken[]; overlaps(.; $c)) then
      .overlapping += [$c.number]
      | .skipped += [{number: $c.number, priority: "p\($eff)", reason: overlap_reason($c; .taken)}]
    else .lanes += [$c | picked] | .taken += [{number: $c.number, labels: $c.labels}]
    end)
  | if .barrier and (.lanes | length) < .want then .waiting = .skipped else . end
  | del(.skipped);

# Claim comments: "<!-- factory-claim:<token> -->" and "<!-- factory-release:<token> -->",
# each at the start of a comment body.
def claim_token: (.body // "") | capture("^<!-- factory-claim:(?<t>[A-Za-z0-9_-]+) -->").t;
def release_token: (.body // "") | capture("^<!-- factory-release:(?<t>[A-Za-z0-9_-]+) -->").t;

# Whose claim on an issue stands, from its comments (input) and our own claim comment's
# id ($mine): the lowest-id claim not released by its picker, among those made within 2
# minutes of the newest one. Racing pickers claim seconds apart; older claims belong to
# earlier runs, and only an unreleased claim can still hold the issue.
def winner($mine):
  [.[] | release_token] as $released
  | [.[] | claim_token as $t | select($released | index($t) | not)
     | {id, at: (.created_at | fromdateiso8601)}] as $claims
  | ([$claims[].at] | max // 0) as $newest
  | [($claims[] | select(.at >= $newest - 120) | .id), $mine] | min;

# The picked issues ($mine: {number, labels}) to give up after claiming: those that
# overlap an issue now in progress (input: {number, labels} list) that was neither in
# progress before ($before) nor picked by us, which another picker claimed meanwhile.
def contested($mine; $before):
  ($mine | map(.number)) as $ours
  | [.[] | select(.number as $n | ($before + $ours) | index($n) | not)
     | {number, labels: [.labels[].name]}] as $others
  | [$mine[] | select(. as $m | any($others[]; overlaps(.; $m))) | .number];
