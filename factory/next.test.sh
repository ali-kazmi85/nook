#!/usr/bin/env bash
# Tests factory/next.sh against canned issue lists via a fake `gh` on PATH.
# Run: ./factory/next.test.sh   (no network; exits non-zero on any failure)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
cat > "$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
if [[ "$*" == *"--state open"* ]]; then cat "$FAKE_OPEN"; else echo "$FAKE_CLOSED"; fi
GH
chmod +x "$tmp/bin/gh"

fails=0
issue() { # number "label label…" [body]
  local labels; labels=$(printf '{"name":"%s"},' factory $2); labels="[${labels%,}]"
  printf '{"number":%s,"title":"t%s","labels":%s,"body":"%s"}' "$1" "$1" "$labels" "${3:-}"
}
check() { # name expected-substring closed-json issue-json…
  local name=$1 want=$2 closed=$3; shift 3
  local list; list=$(IFS=,; echo "[$*]")
  echo "$list" > "$tmp/open.json"
  local out; out=$(PATH="$tmp/bin:$PATH" FAKE_OPEN="$tmp/open.json" FAKE_CLOSED="$closed" "$here/next.sh")
  if [[ "$out" == *"$want"* ]]; then echo "ok   $name"; else echo "FAIL $name: got $out, want $want"; fails=$((fails+1)); fi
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
echo '[]' > "$tmp/open.json"
out=$(PATH="$tmp/bin:$PATH" FAKE_OPEN="$tmp/open.json" FAKE_CLOSED='[]' "$here/next.sh")
if [[ "$out" == *'"status":"empty"'* ]]; then echo "ok   no open issues → empty"; else echo "FAIL empty: $out"; fails=$((fails+1)); fi

exit $fails
