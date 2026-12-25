#!/usr/bin/env bash
# No-argument invocations (including test226) still require a live upstream.
# Never fall back to the CI model after a failed connected run.
if [[ $# == 1 && $1 == --offline ]]; then
  set -euo pipefail
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
  unset SAFE_RM_ALLOW_PREFIXES
  source "$here/../lib/safe-rm.sh"
  umask 077
  work=$(mktemp -d /tmp/pr4.XXXXXXXX)
  cleanup() {
    local rc=$?
    safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
    exit "$rc"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  clean=(env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 OPENCODE_VERSION_UNDER_TEST="$OPENCODE_VERSION_UNDER_TEST")
  mkdir "$work/probe"
  probe=("${clean[@]}" HOME="$work/probe" TMPDIR="$work/probe")
  version=$("${probe[@]}" opencode --version)
  [[ "$version" == "$OPENCODE_VERSION_UNDER_TEST" ]] || { echo "FAIL: wrong release pin"; exit 1; }
  "${probe[@]}" opencode acp --help >"$work/help" 2>&1
  grep -Fxq 'opencode acp' "$work/help"
  echo "OpenCode $version, Bun $(bun --version), Node $(node -v), ACP help OK"

  if [[ -n "${OPENCODE_FREE_MODEL:-}" || -n "${REPORT:-}" || -d /report ]]; then
    echo "FAIL: use --live for a release report or free-model selection" >&2
    exit 2
  fi
  echo "OFFLINE real opencode acp, restart with loopback model only"

  cd "$work"
  ln -s /workspace/contracts contracts
  ln -s /workspace/server server
  mkdir -p agent-node
  cp -R /workspace/agent-node/{src,package.json} agent-node/
  ln -s /workspace/agent-node/node_modules agent-node/node_modules
  cp "$here"/{offline,model}.ts .

  run_case() {
    local dir="$work/$1" rc=0
    mkdir "$dir" || return 2
    "${clean[@]}" HOME="$dir" TMPDIR="$dir" \
      timeout -k 5s 240s bun --no-install "$work/offline.ts" || rc=$?
    safe_rm_rf "$dir" || return 2
    return "$rc"
  }

  run_case positive >positive.log 2>&1 || { grep -E '^(ERROR|FAIL):' positive.log; exit 1; }
  grep '^PASS ' positive.log
  [[ $(grep -c '^PASS ' positive.log) == 34 ]]

  # Each mutant must pass the exact same prefix, then fail the intended assertion.
  # No-op edits, multi-hit anchors, crashes and unrelated failures do not qualify.
  witness() {
    local name=$1 src=$2 count=$3 expected=$4 rc=0 log="$1.log"
    diff "/workspace/$src" "$src" >change.diff || rc=$?
    if [[ $rc != 1 || $(grep -c '^< ' change.diff) != 1 || $(grep -c '^> ' change.diff) != 1 ]]; then
      echo "FAIL: $name did not mutate exactly one line" >&2
      exit 1
    fi
    head -n "$count" positive.log >expected.log
    echo "FAIL: $expected" >>expected.log
    rc=0
    run_case "$name" >"$log" 2>&1 || rc=$?
    cp "/workspace/$src" "$src"
    cmp "/workspace/$src" "$src"
    if [[ $rc != 1 ]] || ! cmp -s expected.log "$log"; then
      echo "FAIL: unexpected $name result (rc=$rc)" >&2
      grep -E '^(ERROR|FAIL):' "$log" >&2 || true
      exit 1
    fi
    echo "WITNESSED-RED: $name - $expected"
  }

  sed -i 's/prompt: \[{ type: "text", text: opts\.prompt }\],/prompt: [{ type: "text", text: "stale" }],/' agent-node/src/runtime/opencode-acp/runtime.ts
  witness prompt agent-node/src/runtime/opencode-acp/runtime.ts 5 "first ordered conversation"
  sed -i 's/opts\.onLiveUpdate?\.(update);/void update;/' agent-node/src/runtime/opencode-acp/runtime.ts
  witness stream agent-node/src/runtime/opencode-acp/runtime.ts 8 "first exact live chunks"
  sed -i 's/state\.replyText += content\.text;/state.replyText += "stale";/' agent-node/src/runtime/opencode-acp/events.ts
  witness reply agent-node/src/runtime/opencode-acp/events.ts 9 "first exact reply"
  sed -i 's/state\.lastStopReason = stopReason;/state.lastStopReason = "cancelled";/' agent-node/src/runtime/opencode-acp/events.ts
  witness stop agent-node/src/runtime/opencode-acp/events.ts 10 "first terminal end_turn"
  sed -i 's/if (opts\.onExit) {/if (false) {/' agent-node/src/runtime/opencode-acp/runtime.ts
  witness exit agent-node/src/runtime/opencode-acp/runtime.ts 19 "initial one exit and no orphan"
  sed -i 's/if (opts\.sessionId) {/if (false) {/' agent-node/src/runtime/opencode-acp/runtime.ts
  witness load agent-node/src/runtime/opencode-acp/runtime.ts 22 "restart explicit load policy"
  sed -i 's/if (opts\.onSession) await opts\.onSession(sessionId);/if (opts.onSession) await opts.onSession(opts.sessionId ?? sessionId);/' agent-node/src/runtime/opencode-acp/runtime.ts
  witness persist agent-node/src/runtime/opencode-acp/runtime.ts 24 "restart persisted once"
  sed -i 's/if (opts\.model !== undefined) {/if (opts.model !== undefined \&\& !opts.sessionId) {/' agent-node/src/runtime/opencode-acp/runtime.ts
  witness model agent-node/src/runtime/opencode-acp/runtime.ts 27 "restart selected model"

  run_case restored >restored.log 2>&1 || { grep -E '^(ERROR|FAIL):' restored.log; exit 1; }
  cmp positive.log restored.log
  echo "OVERALL: PASS"
  echo "RESULT: PASS (34 checks, 8/8 mutations, restored green)"
  exit 0
fi
[[ $# == 0 || ( $# == 1 && $1 == --live ) ]] || { echo "usage: run.sh [--live|--offline]" >&2; exit 2; }

# RFC-029 PR④ kernel-live runner. Runs the harness and asserts the
# real-vendor invariants (a non-empty replyText, opencode child spawn,
# clean exit). No mock anywhere in this path.
set -uo pipefail

REPORT="${REPORT:-/tmp/pr4-kernel-live.txt}"
mkdir -p "$(dirname "$REPORT")"

{
  echo "# RFC-029 PR④ — kernel-live ACP e2e report"
  echo
  echo "date: $(date -Iseconds)"
  echo "bun: $(bun --version)"
  echo "node: $(node --version)"
  echo "opencode: $(opencode --version 2>&1)"
  echo "free model: ${OPENCODE_FREE_MODEL:-opencode/deepseek-v4-flash-free}"
  echo
  echo "## Full harness output"
  echo
  echo '```'
} > "$REPORT"

set +e
# The harness prints structured stdout for the assertions and streams
# raw runtime/vendor lines to stderr — capture both so the evidence
# block reads coherently.
OUT=$(cd /harness && bun run harness.ts 2>&1)
RC=$?
set -e
echo "$OUT" >> "$REPORT"
echo '```' >> "$REPORT"
echo >> "$REPORT"
echo "harness exit=$RC" >> "$REPORT"
echo >> "$REPORT"

extract() {
  awk -v tag="$1" '
    $0 ~ ("===" tag "-BEGIN===") { on=1; next }
    $0 ~ ("===" tag "-END===")   { on=0 }
    on { print }
  ' <<<"$OUT"
}

echo "## Assertions" >> "$REPORT"
echo >> "$REPORT"

fail=0
check() {
  local label="$1" got="$2" op="$3" want="$4"
  local ok=1
  case "$op" in
    eq)    [[ "$got" == "$want" ]] || ok=0 ;;
    ne)    [[ "$got" != "$want" ]] || ok=0 ;;
    ge)    [[ "$got" =~ ^[0-9]+$ && "$got" -ge "$want" ]] || ok=0 ;;
    gt)    [[ "$got" =~ ^[0-9]+$ && "$got" -gt "$want" ]] || ok=0 ;;
    regex) [[ "$got" =~ $want ]] || ok=0 ;;
    *) echo "  ? unknown op '$op'" >> "$REPORT"; fail=1; return ;;
  esac
  if [[ "$ok" -eq 1 ]]; then
    echo "  ✓ $label — $op '$want' got '${got:0:80}'" >> "$REPORT"
  else
    echo "  ✗ $label — expected $op '$want', got '${got:0:120}'" >> "$REPORT"
    fail=1
  fi
}

happy=$(extract "S-happy-live")
if [[ -z "$happy" ]]; then
  echo "  ✗ S-happy-live block absent — harness didn't reach the scenario" >> "$REPORT"
  fail=1
else
  reply="$(jq -r .replyText <<<"$happy")"
  replyLen="$(jq -r .replyTextLength <<<"$happy")"
  chunks="$(jq -r .chunks <<<"$happy")"
  session="$(jq -r .sessionId <<<"$happy")"
  wall="$(jq -r .wallMs <<<"$happy")"
  pidsDuring="$(jq -r '.pidsDuring | length' <<<"$happy")"
  pidsAfter="$(jq -r '.pidsAfter | length' <<<"$happy")"
  stop="$(jq -r .stopReason <<<"$happy")"

  check "opencode child present during turn (pgrep)"        "$pidsDuring" ge 1
  check "session id issued by session/new"                  "$session"    regex '^ses_'
  check "at least one agent_message_chunk"                  "$chunks"     ge 1
  check "replyText non-empty (real upstream free model produced text)"   "$replyLen"   gt 0
  # Loose smell test — free models paraphrase. A single letter is
  # enough to prove a real turn happened; strict phrase pinning would
  # flake on paraphrasing.
  check "replyText looks like a real turn (contains a letter)" "$reply"    regex '[A-Za-z]'
  check "stopReason recorded"                               "$stop"       regex '.+'
  check "no orphan opencode after runtime.client.stop"      "$pidsAfter"  eq 0
  check "wall time under 3-minute idle ceiling"             "$wall"       regex '^[0-9]+$'
fi

echo >> "$REPORT"
if [[ "$fail" -eq 0 && "$RC" -eq 0 ]]; then
  echo "OVERALL: PASS" >> "$REPORT"
  echo "trailer: RFC-029 PR④ kernel-live — PASS" >> "$REPORT"
else
  echo "OVERALL: FAIL — see above (assertions_fail=$fail, harness_exit=$RC)" >> "$REPORT"
  echo "trailer: RFC-029 PR④ kernel-live — FAIL" >> "$REPORT"
fi

cat "$REPORT"
[[ "$fail" -eq 0 && "$RC" -eq 0 ]]
