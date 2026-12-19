#!/usr/bin/env bash
# Tests factory/next.sh against canned issue lists via a fake `gh` on PATH.
# Run: ./factory/next.test.sh   (no network; exits non-zero on any failure)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin" "$tmp/events" "$tmp/state"
# `gh api …/issues/<n>/events` serves $FAKE_EVENTS/<n>.json ([] when absent), fails when
# FAKE_EVENTS_FAIL is set, prints non-JSON with exit 0 when FAKE_EVENTS_GARBAGE is set,
# and logs each such call to $FAKE_CALLS. `gh issue list --label factory:proposals` serves
# $FAKE_TRACKER ([] when absent: no tracker issue) and fails when FAKE_TRACKER_FAIL is set.
# For the lanes picker's claims (factory/lanes.sh): `gh issue edit <n> --add-label` records
# <n> in $FAKE_STATE/claimed, `gh issue comment <n> --body <b>` keeps the comment and prints
# its URL, `gh api …/issues/<n>/comments` serves the kept comments, and `gh issue list
# --label factory:in-progress` lists the open issues in progress or claimed. (factory/
# lanes.test.ts tests claims and races in depth, against a fuller fake.)
cat > "$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
if [[ "$*" == *"--label factory:proposals"* ]]; then
  [[ -z "${FAKE_TRACKER_FAIL:-}" ]] || { echo 'HTTP 502' >&2; exit 1; }
  if [[ -f "$FAKE_TRACKER" ]]; then cat "$FAKE_TRACKER"; else echo '[]'; fi
elif [[ "$1 $2 $4" == "issue edit --add-label" ]]; then echo "$3" >> "$FAKE_STATE/claimed"
elif [[ "$1 $2" == "issue edit" ]]; then :
elif [[ "$1 $2" == "issue comment" ]]; then
  f="$FAKE_STATE/comments-$3.json"; [[ -f "$f" ]] || echo '[]' > "$f"
  id=$((1000 + $(cat "$FAKE_STATE"/comments-*.json | jq -s 'map(length) | add')))
  jq -c --argjson id "$id" --arg b "$5" '. + [{id: $id, created_at: "2026-12-20T10:00:00Z", body: $b}]' "$f" > "$f.new"
  mv "$f.new" "$f"; echo "https://github.com/o/r/issues/$3#issuecomment-$id"
elif [[ "$1" == api && "$2" == */comments* ]]; then
  n=$(sed -E 's#.*/issues/([0-9]+)/comments.*#\1#' <<<"$2")
  if [[ -f "$FAKE_STATE/comments-$n.json" ]]; then cat "$FAKE_STATE/comments-$n.json"; else echo '[]'; fi
elif [[ "$*" == *"--label factory:in-progress"* ]]; then
  jq -c --argjson claimed "[$(paste -sd, "$FAKE_STATE/claimed" 2>/dev/null)]" \
    'map(select((.labels | map(.name) | index("factory:in-progress")) or (.number as $n | $claimed | index($n)))
         | {number, labels})' "$FAKE_OPEN"
elif [[ "$1" == api ]]; then
  n=$(sed -E 's#.*/issues/([0-9]+)/events.*#\1#' <<<"$2"); echo "$n" >> "$FAKE_CALLS"
  [[ -z "${FAKE_EVENTS_FAIL:-}" ]] || exit 1
  [[ -z "${FAKE_EVENTS_GARBAGE:-}" ]] || { echo '<html>rate limited</html>'; exit 0; }
  if [[ -f "$FAKE_EVENTS/$n.json" ]]; then cat "$FAKE_EVENTS/$n.json"; else echo '[]'; fi
elif [[ "$*" == *"--state open"* ]]; then cat "$FAKE_OPEN"; else echo "$FAKE_CLOSED"; fi
GH
chmod +x "$tmp/bin/gh"

fails=0
issue() { # number "label label…" [body]
  local labels; labels=$(printf '{"name":"%s"},' factory $2); labels="[${labels%,}]"
  printf '{"number":%s,"title":"t%s","labels":%s,"body":"%s"}' "$1" "$1" "$labels" "${3:-}"
}
labeled() { # number label time: issue <number> got <label> at <time>, for the next check only
  local f="$tmp/events/$1.json"; [[ -f "$f" ]] || echo '[]' > "$f"
  jq -c --arg l "$2" --arg t "$3" '. + [{event:"labeled", label:{name:$l}, created_at:$t}]' "$f" > "$f.new"
  mv "$f.new" "$f"
}
tracker_body() { # body-lines…: the open proposals tracker #99 with this body, for the next check only
  local body; body=$(printf '%s\n' "$@")
  jq -n --arg b "$body" '[{number: 99, body: $b}]' > "$tmp/tracker.json"
}
tracker() { # pending-section-lines…: a tracker in #99's format with these rows under "## Pending"
  tracker_body "$tracker_header" '## Pending' '' "$@" '' '## Rejected' '' '- R1 · An old idea'
}
tracker_header='Improvements the factory proposes.

**How to act on a proposal**
- **Approve:** tick its box.
- **Reject:** strike the title through (`~~title~~`). The next run moves it to *Rejected*.'
run() { # closed-json [next.sh args…]: runs next.sh on $tmp/open.json; after 10 s its whole process group is killed, so a hang fails
  : > "$tmp/calls"; rm -f "$tmp/state/"*
  local closed=$1; shift
  PATH="$tmp/bin:$PATH" FAKE_OPEN="$tmp/open.json" FAKE_CLOSED="$closed" FAKE_EVENTS="$tmp/events" FAKE_CALLS="$tmp/calls" FAKE_TRACKER="$tmp/tracker.json" \
    FAKE_STATE="$tmp/state" FACTORY_CLAIM_SETTLE=0 \
    perl -e '$p = fork // die; if (!$p) { setpgrp; exec @ARGV } $SIG{ALRM} = sub { kill "KILL", -$p; exit 124 };
      alarm 10; waitpid $p, 0; exit($? >> 8)' "$here/next.sh" "$@" || echo "next.sh exited $?"
  rm -f "$tmp/events/"* "$tmp/tracker.json"
}
check() { # name expected-substring closed-json issue-json…
  local name=$1 want=$2 closed=$3; shift 3
  local list; list=$(IFS=,; echo "[$*]")
  echo "$list" > "$tmp/open.json"
  local out; out=$(run "$closed")
  if [[ "$out" == *"$want"* ]]; then echo "ok   $name"; else echo "FAIL $name: got $out, want $want"; fails=$((fails+1)); fi
}
calls() { # name expected-event-fetches: the issues whose events the last check read, sorted
  local got; got=$(sort -n "$tmp/calls" | tr '\n' ' ')
  if [[ "$got" == "$2" ]]; then echo "ok   $1"; else echo "FAIL $1: fetched events for '$got', want '$2'"; fails=$((fails+1)); fi
}

check "lowest number when no priority" '"number":3' '[]' "$(issue 5 '')" "$(issue 3 '')"
check "p1 beats a lower number" '"number":9' '[]' "$(issue 9 factory:p1)" "$(issue 3 '')"
check "p3 runs after unlabeled (p2)" '"number":8' '[]' "$(issue 2 factory:p3)" "$(issue 8 '')"
check "explicit p2 equals unlabeled" '"number":4' '[]' "$(issue 6 factory:p2)" "$(issue 4 '')"
check "p1 with an open dependency waits" '"number":3' '[]' "$(issue 9 factory:p1 '**Depends on:** #4')" "$(issue 3 '')"
check "p1 with a closed dependency runs" '"number":9' '[4]' "$(issue 9 factory:p1 '**Depends on:** #4')" "$(issue 3 '')"
check "triage and blocked are skipped" '"number":3' '[]' "$(issue 9 'factory:p1 factory:triage')" "$(issue 7 'factory:p1 factory:blocked')" "$(issue 3 factory:p3)"
check "awaiting human merge is skipped" '"number":3' '[]' "$(issue 9 'factory:p1 factory:needs-human-merge')" "$(issue 3 factory:p3)"
check "only awaiting human merge → blocked" '"status":"blocked"' '[]' "$(issue 9 factory:needs-human-merge)"
check "in-progress resumes regardless of priority" '"status":"resume","number":12' '[]' "$(issue 9 factory:p1)" "$(issue 12 'factory:p3 factory:in-progress')"
check "## Acceptance criteria with a list → criteria true" '"criteria":true' '[]' "$(issue 3 '' '**Depends on:** none\n\n## Acceptance criteria\n- [ ] it works')"
check "**Acceptance criteria** with a list → criteria true" '"criteria":true' '[]' "$(issue 3 '' 'Intro\n**Acceptance criteria**\n\n1. it works')"
check "### heading with a checkbox list → criteria true" '"criteria":true' '[]' "$(issue 3 '' '### Acceptance criteria\n- [ ] it works')"
check "CRLF body with a blank line → criteria true" '"criteria":true' '[]' "$(issue 3 '' 'Intro\r\n## Acceptance criteria\r\n\r\n- it works\r\n')"
check "**Acceptance criteria:** with + bullets → criteria true" '"criteria":true' '[]' "$(issue 3 '' '**Acceptance criteria:**\n+ it works')"
check "plain line, suffix and 1) numbering → criteria true" '"criteria":true' '[]' "$(issue 3 '' 'Acceptance criteria (draft):\n1) it works')"
check "no criteria section → criteria false" '"criteria":false' '[]' "$(issue 3 '' '**Depends on:** none\n\nPossible approach: do it.')"
check "criteria heading with no list → criteria false" '"criteria":false' '[]' "$(issue 3 '' '## Acceptance criteria\nTBD')"
check "criteria mentioned in prose only → criteria false" '"criteria":false' '[]' "$(issue 3 '' 'Add acceptance criteria:\n- later')"
check "resume reports criteria too" '"status":"resume","number":12,"title":"t12","criteria":false' '[]' "$(issue 12 factory:in-progress 'no list')"
check "only waiting issues → blocked" '"status":"blocked"' '[]' "$(issue 9 factory:blocked)"

# Priority inheritance (#81): an open prerequisite ranks at the highest priority of its open dependents.
check "unlabelled prerequisite of a p1 beats a lower number" '"number":7,"title":"t7","criteria":false,"inherited_from":9' '[]' "$(issue 9 factory:p1 '**Depends on:** #7')" "$(issue 7 '')" "$(issue 3 '')"
calls "no tie → no event fetches" ''
check "p3 prerequisite of a p1 runs as p1" '"number":7' '[]' "$(issue 9 factory:p1 '**Depends on:** #7')" "$(issue 7 factory:p3)" "$(issue 3 '')"
check "inheritance is transitive" '"number":5,"title":"t5","criteria":false,"inherited_from":9' '[]' "$(issue 9 factory:p1 '**Depends on:** #6')" "$(issue 6 '' '**Depends on:** #5')" "$(issue 5 '')" "$(issue 3 '')"
check "a dependency cycle terminates" '"number":4,"title":"t4","criteria":false,"inherited_from":6' '[]' "$(issue 6 factory:p1 '**Depends on:** #5')" "$(issue 5 '' '**Depends on:** #4, #6')" "$(issue 4 '')" "$(issue 3 '')"
check "triage dependent passes nothing down" '"number":3' '[]' "$(issue 9 'factory:p1 factory:triage' '**Depends on:** #7')" "$(issue 7 '')" "$(issue 3 '')"
check "nor through a triage issue" '"number":3' '[]' "$(issue 9 factory:p1 '**Depends on:** #8')" "$(issue 8 factory:triage '**Depends on:** #7')" "$(issue 7 '')" "$(issue 3 '')"
check "blocked dependent still passes priority down" '"number":7' '[]' "$(issue 9 'factory:p1 factory:blocked' '**Depends on:** #7')" "$(issue 7 '')" "$(issue 3 '')"
check "own label never lowers it" '"number":7' '[]' "$(issue 9 factory:p3 '**Depends on:** #7')" "$(issue 7 factory:p1)" "$(issue 3 '')"
check "own p1 ranks without inherited_from" '"number":7,"title":"t7","criteria":false}' '[]' "$(issue 9 factory:p1 '**Depends on:** #7')" "$(issue 7 factory:p1)" "$(issue 3 '')"

# Tie-break by when the priority label was applied (#81).
labeled 4 factory '2026-12-01T09:00:00Z'; labeled 4 factory:p1 '2026-12-17T12:00:00Z'
labeled 8 factory:p1 '2026-12-17T10:00:00Z'; labeled 8 factory:in-progress '2026-12-17T13:00:00Z'
check "earlier p1 label beats a lower number" '"number":8' '[]' "$(issue 4 factory:p1)" "$(issue 8 factory:p1)"
calls "only the tied issues' events are fetched" '4 8 '
labeled 4 factory:p1 '2026-12-17T08:00:00Z'; labeled 4 factory:p1 '2026-12-17T12:00:00Z'
labeled 8 factory:p1 '2026-12-17T10:00:00Z'
check "a re-applied label counts from its latest application" '"number":8' '[]' "$(issue 4 factory:p1)" "$(issue 8 factory:p1)"
labeled 4 factory:p1 '2026-12-17T12:00:00Z'; labeled 9 factory:p1 '2026-12-17T10:00:00Z'
check "inherited priority uses the dependent's label time" '"number":6,"title":"t6","criteria":false,"inherited_from":9' '[]' "$(issue 4 factory:p1)" "$(issue 9 factory:p1 '**Depends on:** #6')" "$(issue 6 '')" "$(issue 3 factory:p1 '**Depends on:** #9')"
calls "events fetched for every label source of the tied issues" '3 4 9 '
labeled 8 factory:p1 '2026-12-17T10:00:00Z'
check "a label time beats a missing one" '"number":8' '[]' "$(issue 4 factory:p1)" "$(issue 8 factory:p1)"
labeled 8 factory:p1 '2026-12-17T10:00:00Z'
check "only events for another label → number order" '"number":4' '[]' "$(issue 4 factory:p3)" "$(issue 8 factory:p3)"
labeled 8 factory:p2 '2026-12-17T10:00:00Z'
check "p2 ties stay in number order" '"number":4' '[]' "$(issue 4 '')" "$(issue 8 factory:p2)"
calls "p2 ties fetch no events" ''
labeled 8 factory:p1 '2026-12-17T10:00:00Z'
out=$(echo "[$(issue 4 factory:p1),$(issue 8 factory:p1)]" > "$tmp/open.json"; FAKE_EVENTS_FAIL=1 run '[]' 2>/dev/null)
if [[ "$out" == *'"status":"ready","number":4'* ]]; then echo "ok   failed event fetch falls back to the number"; else echo "FAIL event fetch failure: $out"; fails=$((fails+1)); fi
labeled 8 factory:p1 '2026-12-17T10:00:00Z'
echo "[$(issue 4 factory:p1),$(issue 8 factory:p1)]" > "$tmp/open.json"
out=$(FAKE_EVENTS_GARBAGE=1 run '[]' 2>"$tmp/err")
if jq -e '.status == "ready" and .number == 4' <<<"$out" >/dev/null 2>&1 && grep -q "couldn't read label events for #8" "$tmp/err"; then
  echo "ok   non-JSON events fall back to the number with a warning"
else echo "FAIL non-JSON events: stdout $out, stderr $(cat "$tmp/err")"; fails=$((fails+1)); fi

# Preflight (#173): rows in the proposals tracker awaiting filing stop the picker.
pending='- [ ] **R18** · process · S2 · value med · effort S · suggested p2 · seen 1× · QA fails AC breaches
  - #68: evidence that mentions ~~**R5**~~ in a sub-bullet'
tracker "$pending" '- [x] **R7** · process · S2 · value high · effort M · suggested p1 · seen 2× · Lanes → p1' '  - #25: evidence'
check "a ticked row → preflight" '{"status":"preflight","rows":["R7"]}' '[]' "$(issue 3 '')"
tracker '- [ ] **R19** · code-health · S3 · value low · effort S · suggested p3 · seen 1× · ~~Rename things~~' "$pending"
check "a struck-through row → preflight" '{"status":"preflight","rows":["R19"]}' '[]' "$(issue 3 '')"
tracker '- [X] **R7** · process · Lanes' '- [ ] ~~**R19** · code-health · Rename things~~' "$pending"
check "every row needing action is listed" '{"status":"preflight","rows":["R7","R19"]}' '[]' "$(issue 3 '')"
tracker "$pending"
check "the header's ~~title~~ and ~~struck~~ evidence alone → picks a task" '"status":"ready","number":3' '[]' "$(issue 3 '')"
tracker "$pending"; jq '.[0].body += "\n- [x] **R2** · ticked, but under Rejected"' "$tmp/tracker.json" > "$tmp/t.json"
mv "$tmp/t.json" "$tmp/tracker.json"
check "a ticked row outside Pending → picks a task" '"status":"ready","number":3' '[]' "$(issue 3 '')"
tracker
check "an empty Pending section → picks a task" '"status":"ready","number":3' '[]' "$(issue 3 '')"
check "no tracker issue → picks a task" '"status":"ready","number":3' '[]' "$(issue 3 '')"
tracker '- [x] **R7** · process · Lanes'
check "preflight comes before resume" '{"status":"preflight","rows":["R7"]}' '[]' "$(issue 12 factory:in-progress)"
tracker "$pending"
check "resume still wins once the tracker is clear" '"status":"resume","number":12' '[]' "$(issue 12 factory:in-progress)"
# Row forms the picker and step 0 must agree on, and format drift that must not pass silently.
tracker '- [ ] **R20** · process · S3 · value low · effort S · suggested p3 · seen 1× · Parse `~~title~~` strictly'
check "~~ inside a code-span title → picks a task" '"status":"ready","number":3' '[]' "$(issue 3 '')"
tracker '- [ ] **R20** · process · S3 · value low · effort S · suggested ~~p2~~ p1 · seen 1× · Title'
check "a struck field other than the title → picks a task" '"status":"ready","number":3' '[]' "$(issue 3 '')"
tracker '- [ ] **R20** · process · S3 · value low · effort S · suggested p2 · seen 1× · ~~Title~~ → p1'
check "a struck title before a priority override → preflight" '{"status":"preflight","rows":["R20"]}' '[]' "$(issue 3 '')"
tracker '* [x] **R7** · process · Lanes' '+ [x] **R8** · process · Other'
check "* and + bullets → preflight" '{"status":"preflight","rows":["R7","R8"]}' '[]' "$(issue 3 '')"
tracker_body "$tracker_header" '## Pending (2)' '' '- [x] **R7** · process · Lanes'
check "a Pending heading with a count → preflight" '{"status":"preflight","rows":["R7"]}' '[]' "$(issue 3 '')"
tracker '### Process' "$pending" '### Code health' '- [x] **R7** · code-health · Lanes'
check "### sub-headings stay inside Pending → preflight" '{"status":"preflight","rows":["R7"]}' '[]' "$(issue 3 '')"
tracker '- [ ] **R18** · process · Evidence below' '```' '# a shell comment, not a heading' '```' '- [x] **R7** · process · Lanes'
check "a # line in a code fence stays inside Pending → preflight" '{"status":"preflight","rows":["R7"]}' '[]' "$(issue 3 '')"
tracker '- [ ] **R18** · process · Evidence below' '````md' '```' '# not a heading' '```' '````' '- [x] **R7** · process · Lanes'
check "a \`\`\` line inside a \`\`\`\` fence doesn't close it → preflight" '{"status":"preflight","rows":["R7"]}' '[]' "$(issue 3 '')"
tracker '- [ ] **R18** · process · Evidence below' '```' '~~~' '# not a heading' '```js' '```' '- [x] **R7** · process · Lanes'
check "only a bare run of the fence's character closes it → preflight" '{"status":"preflight","rows":["R7"]}' '[]' "$(issue 3 '')"
tracker '- [ ] **R18** · process · Evidence below' '  ``` x ```' '- [x] **R7** · process · Lanes'
check "a \`\`\` line that closes itself is inline code → preflight" '{"status":"preflight","rows":["R7"]}' '[]' "$(issue 3 '')"
tracker '- [x] ~~**R7** · process · Lanes~~'
check "a row both ticked and struck is flagged" '{"status":"preflight","rows":["R7"]}' '[]' "$(issue 3 '')"
tracker "$pending" '- [x] **R7** · process · Lanes' '- [ ] **R20** · process · S3 · suggested p3 · ~~Title~~'
jq '.[0].body |= gsub("\n"; "\r\n")' "$tmp/tracker.json" > "$tmp/t.json"; mv "$tmp/t.json" "$tmp/tracker.json"
check "a CRLF tracker → preflight" '{"status":"preflight","rows":["R7","R20"]}' '[]' "$(issue 3 '')"

fails_loudly() { # name expected-stderr [env…]: next.sh on issue #3 exits 1 with that message
  local name=$1 want=$2; shift 2
  echo "[$(issue 3 '')]" > "$tmp/open.json"
  local out; out=$(if (($#)); then export "$@"; fi; run '[]' 2>"$tmp/err")
  if [[ "$out" == "next.sh exited 1" ]] && grep -qF "$want" "$tmp/err"; then echo "ok   $name"
  else echo "FAIL $name: stdout $out, stderr $(cat "$tmp/err")"; fails=$((fails+1)); fi
}
fails_loudly "an unreadable tracker fails loudly" "couldn't read the factory:proposals tracker (gh failed)" FAKE_TRACKER_FAIL=1
echo '<html>rate limited</html>' > "$tmp/tracker.json"
fails_loudly "a non-JSON tracker response fails loudly" "(not a JSON list of issues)"
tracker_body "$tracker_header" '## Proposals' '' '- [x] **R7** · process · Lanes'
fails_loudly "a tracker without a Pending heading fails loudly" 'no "## Pending" heading in issue #99'
tracker '- [ ] **R18** · process · Evidence below' '  - #68: an unclosed' '    ```' '    code' '- [x] **R7** · process · Lanes'
fails_loudly "an unclosed code fence fails loudly" 'unclosed code fence in issue #99'
tracker_body ''
fails_loudly "an empty tracker body fails loudly" 'no "## Pending" heading in issue #99'

# The priority barrier on a lanes refill (#276): nothing of a lower priority starts while a
# higher-priority ready issue waits for an open lane. Each case is held lane #3 (area:web,
# in progress) and the exact answer of `next.sh --lanes <n> --holding 3`.
refill() { # name lanes expected-json issue-json…: the whole answer, then " | claimed:" and the issues claimed
  local name=$1 n=$2 want=$3; shift 3
  local list; list=$(IFS=,; echo "$*")
  echo "[$(issue 3 'area:web factory:in-progress'),$list]" > "$tmp/open.json"
  local out claimed
  out=$(run '[]' --lanes "$n" --holding 3 2>&1)
  claimed=$({ sort -n "$tmp/state/claimed" 2>/dev/null || true; } | tr '\n' ' ')
  out="$out | claimed: $claimed"
  if [[ "$out" == "$want" ]]; then echo "ok   $name"; else echo "FAIL $name: got $out, want $want"; fails=$((fails+1)); fi
}
lane() { printf '{"status":"ready","number":%s,"title":"t%s","criteria":false}' "$1" "$1"; }
refill "a waiting p2 that runs alone, beside an open lane → no p3 starts; waiting names it" 3 \
  '{"status":"lanes","lanes":[],"overlapping":[4],"lost":[],"waiting":[{"number":4,"priority":"p2","reason":"runs alone"}]} | claimed: ' \
  "$(issue 4 area:factory)" "$(issue 5 'area:api factory:p3')" "$(issue 7 'area:qa factory:p3')"
refill "an unlabelled p2 runs alone too → no p3 starts" 2 \
  '{"status":"lanes","lanes":[],"overlapping":[4],"lost":[],"waiting":[{"number":4,"priority":"p2","reason":"runs alone"}]} | claimed: ' \
  "$(issue 4 '')" "$(issue 5 'area:api factory:p3')"
refill "a p2 that overlaps an open lane's area → no lanes" 2 \
  '{"status":"lanes","lanes":[],"overlapping":[4],"lost":[],"waiting":[{"number":4,"priority":"p2","reason":"shares area:web with #3"}]} | claimed: ' \
  "$(issue 4 'area:web')" "$(issue 5 'area:api factory:p3')"
refill "a p2 sharing the open lane's e2e port block → no lanes" 2 \
  '{"status":"lanes","lanes":[],"overlapping":[1203],"lost":[],"waiting":[{"number":1203,"priority":"p2","reason":"shares an e2e port block with #3"}]} | claimed: ' \
  "$(issue 1203 'area:api')" "$(issue 5 'area:qa factory:p3')"
refill "a p2 waiting on a resumed lane that runs alone → no p3 starts" 3 \
  '{"status":"lanes","lanes":[{"status":"resume","number":6,"title":"t6","criteria":false}],"overlapping":[4],"lost":[],"waiting":[{"number":4,"priority":"p2","reason":"#6 runs alone"}]} | claimed: ' \
  "$(issue 6 'area:infra factory:in-progress')" "$(issue 4 'area:api')" "$(issue 5 'area:qa factory:p3')"
refill "a p1 that overlaps waits; a p2 that fits doesn't start" 3 \
  '{"status":"lanes","lanes":[],"overlapping":[8],"lost":[],"waiting":[{"number":8,"priority":"p1","reason":"shares area:web with #3"}]} | claimed: ' \
  "$(issue 8 'area:web factory:p1')" "$(issue 4 'area:api')"
refill "a p2 that fits → started" 2 \
  "{\"status\":\"lanes\",\"lanes\":[$(lane 4)],\"overlapping\":[],\"lost\":[],\"waiting\":[]} | claimed: 4 " \
  "$(issue 4 'area:api')" "$(issue 5 'area:qa factory:p3')"
refill "two fitting issues at the top priority → both started" 3 \
  "{\"status\":\"lanes\",\"lanes\":[$(lane 4),$(lane 6)],\"overlapping\":[],\"lost\":[],\"waiting\":[]} | claimed: 4 6 " \
  "$(issue 4 'area:api')" "$(issue 6 'area:qa')" "$(issue 5 'area:perf factory:p3')"
refill "a p2 that fits starts beside a p2 that waits; no p3 starts" 4 \
  "{\"status\":\"lanes\",\"lanes\":[$(lane 6)],\"overlapping\":[4],\"lost\":[],\"waiting\":[{\"number\":4,\"priority\":\"p2\",\"reason\":\"shares area:web with #3\"}]} | claimed: 6 " \
  "$(issue 4 'area:web')" "$(issue 6 'area:api')" "$(issue 5 'area:qa factory:p3')"
refill "a p1 that fits starts; a p2 that waits stops the p3s" 4 \
  "{\"status\":\"lanes\",\"lanes\":[$(lane 8)],\"overlapping\":[4],\"lost\":[],\"waiting\":[{\"number\":4,\"priority\":\"p2\",\"reason\":\"runs alone\"}]} | claimed: 8 " \
  "$(issue 8 'area:api factory:p1')" "$(issue 4 'area:factory')" "$(issue 5 'area:qa factory:p3')"
refill "nothing of higher priority waiting → lower priorities fill the free lanes, as before" 4 \
  "{\"status\":\"lanes\",\"lanes\":[$(lane 4),$(lane 5)],\"overlapping\":[],\"lost\":[],\"waiting\":[]} | claimed: 4 5 " \
  "$(issue 4 'area:api')" "$(issue 5 'area:qa factory:p3')"
refill "only lower priorities ready → they start beside the open lane, as before" 3 \
  "{\"status\":\"lanes\",\"lanes\":[$(lane 5),$(lane 7)],\"overlapping\":[],\"lost\":[],\"waiting\":[]} | claimed: 5 7 " \
  "$(issue 5 'area:api factory:p3')" "$(issue 7 'area:qa factory:p3')"
refill "an overlapping p2 skipped, then every free lane filled at p2 → nothing waits" 2 \
  "{\"status\":\"lanes\",\"lanes\":[$(lane 6)],\"overlapping\":[4],\"lost\":[],\"waiting\":[]} | claimed: 6 " \
  "$(issue 4 'area:web')" "$(issue 6 'area:api')" "$(issue 5 'area:qa factory:p3')"
refill "a crashed run's p3 still resumes while a p2 waits" 3 \
  '{"status":"lanes","lanes":[{"status":"resume","number":9,"title":"t9","criteria":false}],"overlapping":[4],"lost":[],"waiting":[{"number":4,"priority":"p2","reason":"runs alone"}]} | claimed: ' \
  "$(issue 9 'area:qa factory:p3 factory:in-progress')" "$(issue 4 'area:factory')" "$(issue 5 'area:api factory:p3')"
echo "[$(issue 3 'area:web factory:in-progress'),$(issue 4 'area:web factory:p1'),$(issue 5 'area:api factory:p3')]" > "$tmp/open.json"
out=$(run '[]' --lanes 2 2>&1)
if [[ "$out" == "{\"status\":\"lanes\",\"lanes\":[{\"status\":\"resume\",\"number\":3,\"title\":\"t3\",\"criteria\":false},$(lane 5)],\"overlapping\":[4],\"lost\":[]}" ]]; then
  echo "ok   the first pick of a run has no barrier and no waiting field"
else echo "FAIL first pick: $out"; fails=$((fails+1)); fi

echo '[]' > "$tmp/open.json"
out=$(run '[]')
if [[ "$out" == *'"status":"empty"'* ]]; then echo "ok   no open issues → empty"; else echo "FAIL empty: $out"; fails=$((fails+1)); fi

exit $fails
