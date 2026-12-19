# The lane picker: sourced by factory/next.sh for `--lanes N` with N from 2 to 9, after the
# preflight and once $open_json, $closed, $here, $settle and label_times are set. Prints one JSON line:
#   {"status":"empty"} or {"status":"blocked","open":[…]}, as next.sh; or
#   {"status":"lanes","lanes":[…],"overlapping":[…],"lost":[…]}, plus "waiting":[…] on a refill
# A refill (`--holding A,B,…`, #192) picks for a run whose live lanes still hold issues A, B, …:
# those fill that many of the N lanes, hold their areas and never come back as resume. Each
# must be open and in progress; otherwise it fails (exit 1) before claiming anything.
#   lanes       - up to N issues to work on at once (fewer the held ones, on a refill).
#                 First each factory:in-progress issue not held, lowest number first, as
#                 {"status":"resume",…} (a previous run didn't finish it). Then ready
#                 issues in next.sh's order, as {"status":"ready",…} with
#                 inherited_from as next.sh, skipping any that overlaps (lanes.jq) an issue
#                 in progress or picked before it. Every ready one is claimed: labelled
#                 factory:in-progress, with a claim comment.
#   overlapping - ready issues skipped, while lanes were free, because they overlap
#   lost        - ready issues picked but given up: another picker claimed the same issue
#                 first, or an overlapping one at the same time, or a claim step failed
#                 (stderr says which)
#   waiting     - refills only (#276): [{"number","priority","reason"},…], the ready issues
#                 that left the free lanes idle. A refill fills lanes one effective priority
#                 at a time, and stops at the first priority where an issue overlaps (reason:
#                 "runs alone", "#N runs alone", "shares area:x with #N" or "shares an e2e
#                 port block with #N") while a lane is still free: nothing of a lower priority
#                 starts while it waits. Resumes come first as before, whatever their priority.
#                 An entry whose reason names a pick that was then lost is dropped: it can
#                 start on the next refill (the lower priorities stay unstarted this time).
# Claims guard the moment of claiming only. Only one coordinator session may run the
# factory in a checkout (scripts/run-lock.mjs enforces it), since a second one would resume
# the first one's in-progress issues. Pickers can still race: a session on another machine,
# or a picker run by hand. Labels alone can't tell which of them added factory:in-progress,
# so each claim also posts a comment, whose id GitHub assigns in order: the lowest
# unreleased claim wins, and the loser releases its own. A claim is checked twice,
# $FACTORY_CLAIM_SETTLE seconds apart (default 3), and wins only if both reads agree, so a
# read that lags behind an earlier claim can't make two winners. After claiming, the picker
# re-reads the in-progress issues and gives up any pick that overlaps an issue claimed
# meanwhile; when two pickers race on overlapping issues, both may give up, so the next run
# picks again: never two overlapping lanes.

lanes_warn() { echo "next.sh: $*" >&2; }

# The command line, as claim and release comments name it.
invocation() { echo "next.sh --lanes $want${holding:+ --holding $holding}"; }

# Posts our release marker on issue $1, so our claim there never counts again.
release_claim() {
  gh issue comment "$1" --body "<!-- factory-release:$token -->
Released by \`$(invocation)\`: $2." >/dev/null ||
    lanes_warn "couldn't post the release of #$1; its claim lapses in 2 minutes"
}

# Whether our claim (comment id $2) on issue $1 stands, by its comments as GitHub serves
# them now. Gives the issue up, with a warning, if it doesn't or can't be read.
claim_stands() {
  local n=$1 id=$2 comments won
  if ! comments=$(gh api "repos/{owner}/{repo}/issues/$n/comments?per_page=100" --paginate) ||
    ! won=$(jq -L "$here" -rs --argjson mine "$id" 'include "lanes"; add // [] | winner($mine)' <<<"$comments" 2>/dev/null); then
    lanes_warn "couldn't read the claims on #$n; not picking it"
    release_claim "$n" "its claim couldn't be checked"
    return 1
  fi
  if [[ "$won" != "$id" ]]; then
    lanes_warn "another picker claimed #$n first; not picking it"
    release_claim "$n" "another picker claimed it first"
    return 1
  fi
}

# Claims issue $1 for lane $2: the label, then a claim comment, whose id it prints. Fails
# if a step fails, or if another picker's claim already stands.
claim() {
  local n=$1 url id
  if ! gh issue edit "$n" --add-label factory:in-progress >/dev/null; then
    lanes_warn "couldn't label #$n factory:in-progress; not picking it"
    return 1
  fi
  if ! url=$(gh issue comment "$n" --body "<!-- factory-claim:$token -->
Claimed for lane $2 of $want by \`$(invocation)\`."); then
    lanes_warn "couldn't post the claim on #$n; not picking it (it stays labelled factory:in-progress, so the next run resumes it)"
    return 1
  fi
  id=${url##*#issuecomment-}
  if [[ ! "$id" =~ ^[0-9]+$ ]]; then
    lanes_warn "couldn't read the claim comment's id on #$n (got '$url'); not picking it"
    release_claim "$n" "its claim couldn't be checked"
    return 1
  fi
  claim_stands "$n" "$id" || return 1
  echo "$id"
}

pick_lanes() {
  want=$1
  holding=$2
  local state eff times claimed=() ids=() kept=() lost=() n i id k=0 now give_up error
  state=$(jq -L "$here" -c --argjson closed "$closed" --argjson want "$want" --argjson held "[$holding]" \
    'include "lanes"; start($closed; $want; $held)' <<<"$open_json")
  error=$(jq -r '.error // empty' <<<"$state")
  if [[ -n "$error" ]]; then
    echo "next.sh: $error; not refilling (pass only the issues of lanes still in progress)" >&2
    exit 1
  fi
  if jq -e 'has("result")' <<<"$state" >/dev/null; then
    jq -c '.result' <<<"$state"
    return
  fi
  # Fill free lanes one effective priority at a time, reading label times only for a tie
  # under an explicit label that still has lanes to fill (as next.sh does for one lane).
  # On a refill, a priority with an issue waiting (take, lanes.jq) ends the filling.
  for eff in 1 2 3; do
    jq -e --argjson e "$eff" '(.lanes | length) < .want and .waiting == [] and any(.ready[]; .eff == $e)' <<<"$state" >/dev/null || continue
    times='{}'
    if ((eff != 2)) && jq -e --argjson e "$eff" '[.ready[] | select(.eff == $e)] | length > 1' <<<"$state" >/dev/null; then
      times=$(label_times "factory:p$eff" $(jq -r --argjson e "$eff" '[.ready[] | select(.eff == $e) | .sources[]] | unique | .[]' <<<"$state"))
    fi
    state=$(jq -L "$here" -c --argjson e "$eff" --argjson times "$times" 'include "lanes"; take($e; $times)' <<<"$state")
  done

  token="$(date -u +%Y%m%dT%H%M%SZ)-$$-$RANDOM$RANDOM"
  for n in $(jq -r '.lanes[] | select(.status == "ready") | .number' <<<"$state"); do
    k=$(jq --argjson n "$n" --argjson held "[$holding]" '.lanes | map(.number) | index($n) + 1 + ($held | length)' <<<"$state")
    if id=$(claim "$n" "$k"); then
      claimed+=("$n")
      ids+=("$id")
    else
      lost+=("$n")
    fi
  done
  # The second read: a claim stands only if it still wins a moment later.
  if ((${#claimed[@]} > 0)); then
    sleep "$settle"
    for ((i = 0; i < ${#claimed[@]}; i++)); do
      if claim_stands "${claimed[$i]}" "${ids[$i]}"; then kept+=("${claimed[$i]}"); else lost+=("${claimed[$i]}"); fi
    done
  fi

  if ((${#kept[@]} > 0)); then
    if ! now=$(gh issue list --label factory:in-progress --state open --limit 300 --json number,labels) ||
      ! give_up=$(jq -L "$here" -r --argjson s "$state" --argjson kept "[$(IFS=,; echo "${kept[*]}")]" \
        'include "lanes";
         contested([$s.taken[] | select(.number as $n | $kept | index($n))]; $s.wip) | .[]' <<<"$now" 2>/dev/null); then
      echo "next.sh: couldn't re-read the in-progress issues after claiming #${kept[*]}; they stay claimed, and the next run resumes them" >&2
      exit 1
    fi
    for n in $give_up; do
      lanes_warn "an issue overlapping #$n was claimed at the same time; giving #$n up"
      release_claim "$n" "an overlapping issue was claimed at the same time"
      gh issue edit "$n" --remove-label factory:in-progress >/dev/null ||
        lanes_warn "couldn't remove factory:in-progress from #$n; the next run resumes it"
      lost+=("$n")
    done
  fi

  jq -c --argjson lost "[$(IFS=,; echo "${lost[*]-}")]" '
    {status: "lanes",
     lanes: [.lanes[] | select(.status == "resume" or (.number as $n | $lost | index($n) | not))],
     overlapping, lost: $lost}
    + if .barrier then
        # A wait on a pick that was lost is over: that issue never started.
        {waiting: [.waiting[] | select((.reason | capture("#(?<n>[0-9]+)").n // null) as $n
                                       | $n == null or ($lost | index($n | tonumber) | not))]}
      else {} end' <<<"$state"
}
