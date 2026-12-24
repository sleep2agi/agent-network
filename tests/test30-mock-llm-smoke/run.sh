#!/usr/bin/env bash
# Deterministic mock protocol and the shared PR review orchestration (#6482).
set -euo pipefail
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_GITHUB_@}" "${!MOCK_LLM_@}" \
  "${!ANTHROPIC_@}" "${!OPENAI_@}" "${!MINIMAX_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
sh "$repo/tests/lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$repo/tests/lib/safe-rm.sh"

work=$(mktemp -d /tmp/test30.XXXXXXXX)
report="$work/report-test30-mock-llm-protocol.txt"
fixtures="$here/fixtures"
module=agent-network/src/mock-llm.ts
cli=agent-network/bin/cli.ts
server=tests/helpers/mock-llm-server.ts
url=http://127.0.0.1:32130
server_pid="" passed=0 red=0
exec 3>&1

stop_server() {
  local pid=$server_pid rc=0
  [[ -n "$pid" ]] || return 0
  kill -TERM "$pid" 2>/dev/null || true
  for _ in {1..30}; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  kill -KILL "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || rc=$?
  server_pid=""
  [[ $rc == 0 || $rc == 143 ]]
}

restore() {
  cp "$work/$1.orig" "$work/$2" && cmp -s "$work/$2" "$repo/$2"
}
cleanup() {
  local rc=$? failed=0
  stop_server || failed=1
  if [[ -f "$work/module.orig" ]]; then restore module "$module" || failed=1; fi
  if [[ -f "$work/cli.orig" ]]; then restore cli "$cli" || failed=1; fi
  if [[ -f "$report" ]]; then cat "$report" >&3 || failed=1; fi
  safe_rm_rf "$work" || failed=1
  if (( rc == 0 )); then rc=$failed; fi
  if (( rc == 0 )); then echo "RESULT: PASS=$passed FAIL=0" >&3; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

pass() { passed=$((passed + 1)); echo "PASS: $1"; }
fail() { echo "FAIL: $1"; exit 1; }
export HOME="$work/home" TMPDIR="$work/tmp"
clean=(env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" NO_COLOR=1)
http() { curl -q --noproxy '*' -sS --max-time 3 "$@"; }

start_server() {
  local phase=$1
  stderr="$work/$phase.err"
  "${clean[@]}" MOCK_LLM_REPLIES_FILE="$fixtures/replies.jsonl" MOCK_LLM_PORT=32130 \
    bun "$server" >"$phase.out" 2>"$stderr" &
  server_pid=$!
  for _ in {1..50}; do
    kill -0 "$server_pid" 2>/dev/null || fail "$phase server exited"
    if http -f "$url/health" >health.json 2>/dev/null; then
      jq -e '.ok == true and .rules == 4' health.json >/dev/null || fail "$phase health"
      return
    fi
    sleep 0.1
  done
  fail "$phase server not ready"
}

reply() {
  jq -cn --arg prompt "$1" '{prompt:$prompt}' |
    http -f -H 'Content-Type: application/json' --data-binary @- "$url/reply"
}
matches() {
  jq -e --argjson index "$2" --arg text "$3" \
    '.ok == true and .matched == true and .rule_index == $index and .reply == $text' \
    <<<"$1" >/dev/null
}
first_match() { matches "$1" 0 'broad review response'; }
fallback() {
  jq -e '.ok == true and .matched == false and has("rule_index") and .rule_index == null
    and .reply == "(mock LLM: no rule matched)"' <<<"$1" >/dev/null
}
warned() { grep -Fq '[mock-llm] warning: no rule matched prompt' "$stderr"; }

reject_fixture() {
  local name=$1 reason=$2 rc=0
  timeout -k 2s 10s "${clean[@]}" MOCK_LLM_REPLIES_FILE="$fixtures/$name.jsonl" \
    MOCK_LLM_PORT=32130 bun "$server" >"$name.out" 2>"$name.err" || rc=$?
  [[ $rc == 1 && ! -s "$name.out" ]] && grep -Fq "$reason" "$name.err" \
    || fail "$name must be rejected before listen (rc=$rc)"
  pass "$3"
}

protocol() {
  local first step_a step_b repeat_a repeat_b miss status
  start_server protocol
  pass "health exposes immutable rule count"
  first=$(reply 'please review security now')
  first_match "$first" || fail "first match"
  pass "first matching rule wins"
  step_a=$(reply 'step-1 introduce yourself')
  step_b=$(reply 'step-2 yesterday')
  matches "$step_a" 2 'Hi, I am reviewer A.' && matches "$step_b" 3 'Yesterday I reviewed PR 42.' \
    || fail "step fixtures"
  pass "step discriminators support multi-turn fixtures"
  repeat_a=$(reply 'step-1 introduce yourself')
  repeat_b=$(reply 'step-1 introduce yourself')
  [[ "$repeat_a" == "$step_a" && "$repeat_b" == "$repeat_a" ]] || fail "stateless repeat"
  pass "repeated prompt is stateless and deterministic"
  miss=$(reply 'no fixture matches this prompt')
  fallback "$miss" && warned || fail "fallback warning"
  pass "unmatched prompt returns fallback and warns"
  status=$(http -o bad.json -w '%{http_code}' -H 'Content-Type: application/json' --data '{' "$url/reply")
  [[ "$status" == 400 ]] && jq -e '.ok == false and .error == "invalid_json"' bad.json >/dev/null \
    || fail "invalid request"
  pass "invalid request JSON fails closed"
  stop_server

  local keys='must contain exactly one in_substring and one out'
  reject_fixture invalid 'invalid JSON on line 2' "malformed rules fail before listen"
  reject_fixture unknown-key "$keys" "unknown rule keys fail before listen"
  reject_fixture duplicate-key "$keys" "duplicate rule keys fail before listen"
  reject_fixture non-string 'out must be a non-empty string' "non-string rule values fail before listen"
}

# env -i makes absent opt-in distinct from an explicitly empty fixture path.
demo() {
  local name=$1
  shift
  demo_rc=0
  timeout -k 2s 30s "${clean[@]}" "$@" bun "$cli" demo pr-review \
    --diff "$fixtures/sample.diff" --suffix "$name" --out "$work/$name.md" \
    >"$name.out" 2>"$name.err" || demo_rc=$?
}
hub_guard() { grep -Fq '没有 hub' "$1.err"; }
no_review() {
  local rc=0
  grep -Fq '使用确定性 mock LLM' "$1.out" || rc=$?
  [[ $demo_rc == 1 && $rc == 1 && ! -e "$1.md" && ! -L "$1.md" ]]
}
missing_rules() {
  no_review "$1" || fail "$1 must exit 1 without a review (rc=$demo_rc)"
  expect_red hub_guard "$1"
  grep -Fq 'MOCK_LLM_REPLIES_FILE is required' "$1.err" || fail "$1 wrong mock configuration failure"
}
orchestration() {
  echo "L1 real demo orchestration with deterministic replies"
  demo mock30 MOCK_LLM_REPLIES_FILE="$fixtures/demo-replies.jsonl"
  [[ $demo_rc == 0 ]] && grep -Fq '使用确定性 mock LLM' mock30.out || fail "mock demo (rc=$demo_rc)"
  awk '
    index($0, "[3/6] 广播 review task 给 3 reviewer (parallel)") { stage=1 }
    stage==1 && index($0, "[4/6] barrier 收齐 3 份 review") { stage=2 }
    stage==2 && index($0, "[5/6] judge 整合") { stage=3 }
    stage==3 && index($0, "[6/6] 写入 review") { stage=4 }
    END { exit stage!=4 }
  ' mock30.out || fail "review stage order"
  local text
  for text in '**决议：** LGTM' '无安全问题。' '无性能问题。' '无风格问题。'; do
    grep -Fq "$text" mock30.md || fail "missing reviewer or judge output"
  done
  pass "real pr-review fan-out, barrier, and markdown use deterministic replies"

  demo real30
  no_review real30 && hub_guard real30 || fail "unset env must preserve Hub preflight (rc=$demo_rc)"
  pass "unset mock env preserves the real Hub preflight"
  # Presence selects the mock parser even when the value is empty. This
  # supplies the expected error for the forced opt-in mutation below.
  demo empty30 MOCK_LLM_REPLIES_FILE=
  missing_rules empty30
  echo "CONTROL: explicit empty fixture rejected before review"
}

# Require the original predicate to fail with rc 1. A parser or I/O error
# must never count as a killed mutation.
expect_red() {
  local rc=0
  "$@" || rc=$?
  [[ $rc == 1 ]] || fail "$1 expected rejection (rc=$rc)"
}
witness() {
  red=$((red + 1))
  echo "WITNESSED-RED: $1 $2 ($3)"
}

mutations() {
  local changed miss
  cp "$module" module.orig
  sed -i 's/rules\.findIndex((rule) => prompt\.includes(rule\.in_substring))/rules.findLastIndex((rule) => prompt.includes(rule.in_substring))/' agent-network/src/mock-llm.ts
  if cmp -s "$module" module.orig; then fail "first-match mutation did not apply"; fi
  start_server last
  changed=$(reply 'please review security now')
  expect_red first_match "$changed"
  matches "$changed" 1 'narrow response that must lose to the first rule' || fail "wrong last-match response"
  stop_server
  restore module "$module"
  witness L2 first-match "rule 1 replaced rule 0"

  sed -i '/warn(`\[mock-llm\] warning: no rule matched prompt/d' agent-network/src/mock-llm.ts
  if cmp -s "$module" module.orig; then fail "fallback-warning mutation did not apply"; fi
  start_server silent
  miss=$(reply 'no fixture matches this prompt')
  stop_server
  fallback "$miss" || fail "fallback response changed"
  expect_red warned
  restore module "$module"
  witness L3 fallback-warning "exact fallback returned without the warning"

  cp "$cli" cli.orig
  sed -i 's/const mockMode = Object\.prototype\.hasOwnProperty\.call(process\.env, "MOCK_LLM_REPLIES_FILE");/const mockMode = true;/' agent-network/bin/cli.ts
  if cmp -s "$cli" cli.orig; then fail "mock-opt-in mutation did not apply"; fi
  demo mutated30
  missing_rules mutated30
  restore cli "$cli"
  witness L4 mock-opt-in "missing rules error replaced Hub preflight"
}

main() {
  # Mutate a private copy. The helper's relative import must resolve that copy.
  cd "$work"
  mkdir -p "$HOME" "$TMPDIR" agent-network tests/helpers
  cp -a "$repo/agent-network/"{src,bin,package.json,tsconfig.json} agent-network/
  ln -s "$repo/agent-network/node_modules" agent-network/node_modules
  ln -s "$repo/contracts" "$repo/server" .
  cp "$repo/$server" "$server"
  (cd agent-network && "${clean[@]}" bun run typecheck)
  pass "agent-network typecheck"
  protocol
  orchestration
  mutations
  [[ $passed == 13 && $red == 3 ]] || fail "incomplete coverage"
  echo "mutation_red=$red/3 source_restored=yes"
}

main >"$report" 2>&1
